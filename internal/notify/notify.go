// Package notify fans the human-facing notification feed (user_notifications,
// `nine notifications`) out to configured sinks — webhook, ntfy, email
// (ROADMAP §5 F-e). The Dispatcher is a journal subscriber: every
// UserNotificationCreate journals a `notification` event, so one hook point
// covers every producer (notify_user, supervisor reactions, budget pauses).
//
// Delivery is at-least-once like any journal subscription: a sink may see a
// duplicate if the daemon dies between the sink call and the cursor advance.
package notify

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"nine/internal/config"
	"nine/internal/logsafe"
	"nine/internal/memory"
)

// Notification is one feed entry to deliver.
type Notification struct {
	ID      string `json:"id"`
	AgentID string `json:"agent_id,omitempty"`
	Message string `json:"message"`
}

// Sink delivers one notification to one destination.
type Sink interface {
	Name() string // for logs; redacted via logsafe
	Send(ctx context.Context, n Notification) error
}

var httpClient = &http.Client{Timeout: 10 * time.Second}

// WebhookSink POSTs the notification as JSON to a URL.
type WebhookSink struct {
	URL string
}

func (s WebhookSink) Name() string { return "webhook:" + logsafe.Value(s.URL) }

func (s WebhookSink) Send(ctx context.Context, n Notification) error {
	body, _ := json.Marshal(n)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.URL, strings.NewReader(string(body)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close() //nolint:errcheck
	if resp.StatusCode >= 300 {
		return fmt.Errorf("webhook %s: status %d", logsafe.Value(s.URL), resp.StatusCode)
	}
	return nil
}

// NtfySink POSTs the message to an ntfy topic.
type NtfySink struct {
	Server string // base URL, e.g. https://ntfy.sh
	Topic  string
	Title  string
}

func (s NtfySink) Name() string {
	return "ntfy:" + logsafe.Value(s.Server) + "/" + s.Topic
}

func (s NtfySink) Send(ctx context.Context, n Notification) error {
	url := strings.TrimSuffix(s.Server, "/") + "/" + s.Topic
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(n.Message))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	if s.Title != "" {
		req.Header.Set("Title", s.Title)
	} else {
		req.Header.Set("Title", "nine")
	}
	req.Header.Set("Priority", "default")
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close() //nolint:errcheck
	if resp.StatusCode >= 300 {
		return fmt.Errorf("ntfy %s: status %d", s.Name(), resp.StatusCode)
	}
	return nil
}

// SinksFromConfig builds the configured sinks; a bad entry is an error at boot.
func SinksFromConfig(cfgs []config.NotificationSinkConfig) ([]Sink, error) {
	var sinks []Sink
	for i, c := range cfgs {
		switch c.Type {
		case "webhook":
			sinks = append(sinks, WebhookSink{URL: c.URL})
		case "ntfy":
			sinks = append(sinks, NtfySink{Server: c.URL, Topic: c.Topic, Title: c.Title})
		case "email":
			sinks = append(sinks, EmailSink{
				Host: c.SMTPHost, Port: c.SMTPPort, From: c.From, To: c.To,
				Username: c.Username, Password: c.Password, Subject: c.Title,
			})
		default:
			return nil, fmt.Errorf("[[notifications.sink]] #%d: unknown type %q", i+1, c.Type)
		}
	}
	return sinks, nil
}

// Dispatcher is a subscribe.Handler over journaled `notification` events that
// fanned out to every sink. Sinks run concurrently; a failing sink is logged
// and does not block the others or wedge the cursor.
type Dispatcher struct {
	sinks []Sink
}

func NewDispatcher(sinks []Sink) *Dispatcher { return &Dispatcher{sinks: sinks} }

func (d *Dispatcher) ID() string      { return "notification-sinks" }
func (d *Dispatcher) Types() []string { return []string{memory.EvNotification} }

func (d *Dispatcher) Handle(ctx context.Context, ev memory.SessionEvent) error {
	var p struct {
		ID      string `json:"id"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(ev.Payload, &p); err != nil {
		return err
	}
	n := Notification{ID: p.ID, AgentID: ev.AgentID, Message: p.Message}

	var wg sync.WaitGroup
	for _, s := range d.sinks {
		wg.Add(1)
		go func(s Sink) {
			defer wg.Done()
			if err := s.Send(ctx, n); err != nil {
				slog.Warn("notification sink failed", "sink", s.Name(), "id", n.ID, "err", err)
			}
		}(s)
	}
	wg.Wait()
	return nil
}
