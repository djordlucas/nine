package notify

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/smtp"
	"strings"
)

// EmailSink delivers the notification as an email over SMTP (net/smtp).
// Port 465 means implicit TLS; anything else (default 587) is plain + STARTTLS
// when the server offers it. AUTH is used only when Username is set.
type EmailSink struct {
	Host     string
	Port     int
	From     string
	To       []string
	Username string
	Password string
	Subject  string // defaults to "nine notification"
}

func (s EmailSink) Name() string { return "email:" + s.Host }

func (s EmailSink) Send(ctx context.Context, n Notification) error {
	port := s.Port
	if port == 0 {
		port = 587
	}
	addr := net.JoinHostPort(s.Host, fmt.Sprintf("%d", port))

	subject := s.Subject
	if subject == "" {
		subject = "nine notification"
	}
	body := fmt.Sprintf("From: %s\r\nTo: %s\r\nSubject: %s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n",
		s.From, strings.Join(s.To, ", "), subject, n.Message)

	var auth smtp.Auth
	if s.Username != "" {
		auth = smtp.PlainAuth("", s.Username, s.Password, s.Host)
	}

	if port == 465 {
		// Implicit TLS.
		conn, err := tls.Dial("tcp", addr, &tls.Config{ServerName: s.Host}) //nolint:gosec // operator-configured server
		if err != nil {
			return err
		}
		c, err := smtp.NewClient(conn, s.Host)
		if err != nil {
			return err
		}
		defer c.Close() //nolint:errcheck
		return s.send(c, auth, body)
	}
	return smtp.SendMail(addr, auth, s.From, s.To, []byte(body))
}

func (s EmailSink) send(c *smtp.Client, auth smtp.Auth, body string) error {
	if auth != nil {
		if ok, _ := c.Extension("AUTH"); ok {
			if err := c.Auth(auth); err != nil {
				return err
			}
		}
	}
	if err := c.Mail(s.From); err != nil {
		return err
	}
	for _, to := range s.To {
		if err := c.Rcpt(to); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write([]byte(body)); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}
