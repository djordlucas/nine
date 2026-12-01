package config

import "testing"

func TestNotificationsValidate(t *testing.T) {
	ok := NotificationsConfig{Sinks: []NotificationSinkConfig{
		{Type: "webhook", URL: "https://h/x"},
		{Type: "ntfy", URL: "https://ntfy.sh", Topic: "nine"},
		{Type: "email", SMTPHost: "smtp.x", From: "a@b", To: []string{"c@d"}},
	}}
	if err := ok.Validate(); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	bad := []NotificationsConfig{
		{Sinks: []NotificationSinkConfig{{Type: "webhook"}}},                    // no url
		{Sinks: []NotificationSinkConfig{{Type: "ntfy", URL: "https://n"}}},     // no topic
		{Sinks: []NotificationSinkConfig{{Type: "email", SMTPHost: "s"}}},       // no from/to
		{Sinks: []NotificationSinkConfig{{Type: "sms"}}},                        // unknown type
	}
	for i, b := range bad {
		if err := b.Validate(); err == nil {
			t.Errorf("bad config #%d accepted", i)
		}
	}
	if err := (NotificationsConfig{}).Validate(); err != nil {
		t.Errorf("empty [notifications] rejected: %v", err)
	}
}
