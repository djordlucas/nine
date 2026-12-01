package notify

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"nine/internal/config"
	"nine/internal/memory"
)

func TestWebhookSinkPostsJSON(t *testing.T) {
	var gotBody []byte
	var gotCT string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCT = r.Header.Get("Content-Type")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(204)
	}))
	defer srv.Close()

	s := WebhookSink{URL: srv.URL + "/hook"}
	if err := s.Send(context.Background(), Notification{ID: "n1", AgentID: "a1", Message: "goal stalled"}); err != nil {
		t.Fatalf("send: %v", err)
	}
	if gotCT != "application/json" {
		t.Errorf("content-type = %q", gotCT)
	}
	var n Notification
	if err := json.Unmarshal(gotBody, &n); err != nil || n.ID != "n1" || n.AgentID != "a1" || n.Message != "goal stalled" {
		t.Errorf("body = %s (err %v)", gotBody, err)
	}
}

func TestWebhookSinkNon2xxFails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(500)
	}))
	defer srv.Close()
	if err := (WebhookSink{URL: srv.URL}).Send(context.Background(), Notification{ID: "n1", Message: "x"}); err == nil {
		t.Fatal("expected error on 500")
	}
}

func TestNtfySinkPostsToTopic(t *testing.T) {
	var gotPath, gotBody, gotTitle string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotTitle = r.Header.Get("Title")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
	}))
	defer srv.Close()

	s := NtfySink{Server: srv.URL + "/", Topic: "nine-alerts", Title: "Nine"}
	if err := s.Send(context.Background(), Notification{ID: "n2", Message: "gap reported"}); err != nil {
		t.Fatalf("send: %v", err)
	}
	if gotPath != "/nine-alerts" {
		t.Errorf("path = %q, want /nine-alerts", gotPath)
	}
	if gotBody != "gap reported" || gotTitle != "Nine" {
		t.Errorf("body/title = %q/%q", gotBody, gotTitle)
	}
}

func TestDispatcherFansOut(t *testing.T) {
	var got []Notification
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var n Notification
		b, _ := io.ReadAll(r.Body)
		if json.Unmarshal(b, &n) == nil {
			got = append(got, n)
		}
	}))
	defer srv.Close()

	d := NewDispatcher([]Sink{WebhookSink{URL: srv.URL}})
	if d.ID() == "" || len(d.Types()) != 1 || d.Types()[0] != memory.EvNotification {
		t.Fatalf("dispatcher identity = %q %v", d.ID(), d.Types())
	}
	payload, _ := json.Marshal(map[string]any{"id": "n9", "message": "budget spent"})
	if err := d.Handle(context.Background(), memory.SessionEvent{
		Seq: 7, AgentID: "goal-1", Type: memory.EvNotification, Payload: payload,
	}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if len(got) != 1 || got[0].ID != "n9" || got[0].AgentID != "goal-1" || got[0].Message != "budget spent" {
		t.Errorf("delivered = %+v", got)
	}
}

// fakeSMTP is a minimal SMTP server capturing DATA bodies.
type fakeSMTP struct {
	ln    net.Listener
	bodies chan string
}

func startFakeSMTP(t *testing.T) *fakeSMTP {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeSMTP{ln: ln, bodies: make(chan string, 4)}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	t.Cleanup(func() { ln.Close() }) //nolint:errcheck
	return f
}

func (f *fakeSMTP) serve(c net.Conn) {
	defer c.Close() //nolint:errcheck
	buf := make([]byte, 4096)
	write := func(s string) { c.Write([]byte(s)) } //nolint:errcheck
	write("220 fake SMTP\r\n")
	inData := false
	var data strings.Builder
	for {
		n, err := c.Read(buf)
		if err != nil {
			return
		}
		line := string(buf[:n])
		if inData {
			data.WriteString(line)
			if strings.HasSuffix(data.String(), "\r\n.\r\n") {
				inData = false
				f.bodies <- strings.TrimSuffix(data.String(), "\r\n.\r\n")
				data.Reset()
				write("250 ok\r\n")
			}
			continue
		}
		cmd := strings.ToUpper(strings.Fields(strings.TrimRight(line, "\r\n"))[0])
		switch cmd {
		case "EHLO", "HELO":
			write("250-fake\r\n250 8BITMIME\r\n")
		case "MAIL", "RCPT":
			write("250 ok\r\n")
		case "DATA":
			write("354 go\r\n")
			inData = true
		case "QUIT":
			write("221 bye\r\n")
			return
		default:
			write("250 ok\r\n")
		}
	}
}

func TestEmailSinkSends(t *testing.T) {
	f := startFakeSMTP(t)
	host, port, _ := net.SplitHostPort(f.ln.Addr().String())
	var portNum int
	fmt.Sscanf(port, "%d", &portNum)

	s := EmailSink{Host: host, Port: portNum, From: "nine@localhost", To: []string{"ops@localhost"}, Subject: "Nine"}
	if err := s.Send(context.Background(), Notification{ID: "n3", Message: "goal paused"}); err != nil {
		t.Fatalf("send: %v", err)
	}
	select {
	case body := <-f.bodies:
		if !strings.Contains(body, "Subject: Nine") || !strings.Contains(body, "goal paused") || !strings.Contains(body, "To: ops@localhost") {
			t.Errorf("mail body missing fields:\n%s", body)
		}
	default:
		t.Fatal("no DATA received")
	}
}

func TestSinksFromConfig(t *testing.T) {
	sinks, err := SinksFromConfig([]config.NotificationSinkConfig{
		{Type: "webhook", URL: "https://hooks.example/x"},
		{Type: "ntfy", URL: "https://ntfy.sh", Topic: "nine", Title: "Nine"},
		{Type: "email", SMTPHost: "smtp.example", From: "a@b", To: []string{"c@d"}},
	})
	if err != nil || len(sinks) != 3 {
		t.Fatalf("sinks = %v, err %v", sinks, err)
	}
	if _, err := SinksFromConfig([]config.NotificationSinkConfig{{Type: "carrier-pigeon"}}); err == nil {
		t.Error("expected error for unknown sink type")
	}
}
