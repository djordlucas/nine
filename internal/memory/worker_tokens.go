package memory

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"time"
)

// Scoped bearer tokens for agent-worker / external-agent API access
// (adr/agent-processes.md Q5): the daemon mints a short-lived, role-scoped
// token per worker; only its sha256 is stored, and expiry is enforced at
// validation. The operator's configured [api].auth_token is untouched.

// WorkerTokenInfo is what a validated token carries.
type WorkerTokenInfo struct {
	AgentID   string
	Role      string
	ExpiresAt time.Time
}

func workerTokenHash(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// WorkerTokenCreate mints a scoped token for agentID/role valid for ttl and
// returns the raw token (shown once; only its hash is stored).
func (s *Store) WorkerTokenCreate(agentID, role string, ttl time.Duration) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	raw := base64.RawURLEncoding.EncodeToString(b)
	_, err := s.db.Exec(
		`INSERT INTO worker_tokens (token_hash, agent_id, role, expires_at) VALUES (?, ?, ?, ?)`,
		workerTokenHash(raw), agentID, role, time.Now().Add(ttl).Unix())
	if err != nil {
		return "", err
	}
	return raw, nil
}

// WorkerTokenValidate reports the token's scope when raw is a live worker
// token. An expired token is deleted and reported invalid.
func (s *Store) WorkerTokenValidate(raw string) (WorkerTokenInfo, bool, error) {
	var info WorkerTokenInfo
	var exp int64
	err := s.db.QueryRow(
		`SELECT agent_id, role, expires_at FROM worker_tokens WHERE token_hash = ?`,
		workerTokenHash(raw)).Scan(&info.AgentID, &info.Role, &exp)
	if err == sql.ErrNoRows {
		return WorkerTokenInfo{}, false, nil
	}
	if err != nil {
		return WorkerTokenInfo{}, false, err
	}
	info.ExpiresAt = time.Unix(exp, 0)
	if time.Now().After(info.ExpiresAt) {
		_, _ = s.db.Exec(`DELETE FROM worker_tokens WHERE token_hash = ?`, workerTokenHash(raw))
		return WorkerTokenInfo{}, false, nil
	}
	return info, true, nil
}

// WorkerTokenRevokeAgent revokes every token of one agent — called when the
// agent's worker connection closes (adr/agent-processes.md §5).
func (s *Store) WorkerTokenRevokeAgent(agentID string) error {
	_, err := s.db.Exec(`DELETE FROM worker_tokens WHERE agent_id = ?`, agentID)
	return err
}
