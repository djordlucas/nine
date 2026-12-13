//go:build !wasip1 && !wasip2 && !tinygo

package agent

import (
	"context"
	"encoding/json"
	"fmt"

	"nine/internal/embed"
	"nine/internal/llm"
	"nine/internal/memory"
)

var skillToolDefs = []llm.ToolDef{
	{
		Name:        "skill_list",
		DisplayName: "List Skills",
		Description: "List all available skills with their names, descriptions, and tags.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{}}`),
	},
	{
		Name:        "skill_read",
		DisplayName: "Read Skill",
		Description: "Read the full content of a skill by name.",
		InputSchema: json.RawMessage(`{"type":"object","required":["name"],"properties":{"name":{"type":"string"}}}`),
	},
	{
		Name:        "skill_search",
		DisplayName: "Search Skills",
		Description: "Semantically search available skills by a natural-language query, returning the most relevant skill names and descriptions. Use this to find a skill when you do not know its exact name or when the task changes; then skill_read the one you want.",
		InputSchema: json.RawMessage(`{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"top_k":{"type":"integer","description":"Number of results (default 5)"}}}`),
	},
	{
		Name:        "skill_write",
		DisplayName: "Write Skill",
		Description: "Create or replace one of your own skills (a markdown how-to note). Built-in skills are read-only and cannot be overwritten.",
		InputSchema: json.RawMessage(`{"type":"object","required":["name","description","content"],"properties":{"name":{"type":"string"},"description":{"type":"string"},"tags":{"type":"array","items":{"type":"string"}},"content":{"type":"string"}}}`),
	},
	{
		Name:        "skill_modify",
		DisplayName: "Modify Skill",
		Description: "Update one of your own skills, replacing description, tags, and/or content as provided. Built-in skills cannot be modified.",
		InputSchema: json.RawMessage(`{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"description":{"type":"string"},"tags":{"type":"array","items":{"type":"string"}},"content":{"type":"string"}}}`),
	},
}

// RegisterSkillTools registers the core-intercepted skill_list/read/write/modify
// handlers into d, backed by the memory store. File-backed skills — built-in and
// user (both boot-seeded, see memory.SkillSourceImmutable) — are immutable:
// skill_write refuses to overwrite one and skill_modify refuses to change one.
// When embedder is non-nil, write/modify also (re-)embed the skill's
// description into the "skills" vector namespace so it is semantically retrievable.
//
// allow, when non-nil, scopes the read side (list/search/read) to those skill
// names — a session run from a stored agent sees only the agent's skills
// (adr/agents-concept.md A3). Writes stay daemon-wide: one store, two scopes.
func RegisterSkillTools(d *Dispatcher, store *memory.Store, embedder embed.Embedder, allow []string) {
	var allowSet map[string]bool
	if allow != nil {
		allowSet = make(map[string]bool, len(allow))
		for _, name := range allow {
			allowSet[name] = true
		}
	}
	allowed := func(name string) bool { return allowSet == nil || allowSet[name] }

	embedSkill := func(name, description string) {
		if embedder == nil || description == "" {
			return
		}
		vec, err := embedder.Embed(context.Background(), description)
		if err != nil {
			return
		}
		store.VectorStore("skills:"+name, "skills", name, vec) //nolint:errcheck
	}

	// skill_search ranks the "skills" vector namespace against a model-supplied
	// query (embedSkill and the boot seed keep that namespace current). Gated on
	// an embedder, like the memory semantic tools: without one there is nothing
	// to rank against, and the builder omits the def from the advertised set.
	if embedder != nil {
		d.handlers["skill_search"] = func(_ context.Context, args json.RawMessage) (string, error) {
			var req struct {
				Query string `json:"query"`
				TopK  int    `json:"top_k"`
			}
			if err := json.Unmarshal(args, &req); err != nil {
				return "", fmt.Errorf("skill_search: %w", err)
			}
			if req.Query == "" {
				return "", fmt.Errorf("skill_search: query is required")
			}
			if req.TopK <= 0 {
				req.TopK = 5
			}
			vec, err := embedder.Embed(context.Background(), req.Query)
			if err != nil {
				return "", fmt.Errorf("embed: %w", err)
			}
			results, err := store.VectorQuery("skills", vec, req.TopK)
			if err != nil {
				return "", fmt.Errorf("vector query: %w", err)
			}
			type hit struct {
				Name        string  `json:"name"`
				Description string  `json:"description"`
				Score       float32 `json:"score"`
			}
			hits := make([]hit, 0, len(results))
			for _, r := range results {
				if !allowed(r.Key) {
					continue
				}
				h := hit{Name: r.Key, Score: r.Score}
				if sk, found, err := store.SkillGet(r.Key); err == nil && found {
					h.Description = sk.Description
				}
				hits = append(hits, h)
			}
			data, err := json.Marshal(map[string]any{"results": hits})
			if err != nil {
				return "", err
			}
			return string(data), nil
		}
	}

	d.handlers["skill_list"] = func(_ context.Context, _ json.RawMessage) (string, error) {
		if allowSet == nil {
			return store.SkillListJSON()
		}
		skills, err := store.SkillList()
		if err != nil {
			return "", err
		}
		out := make([]memory.Skill, 0, len(skills))
		for _, sk := range skills {
			if allowed(sk.Name) {
				sk.Content = ""
				out = append(out, sk)
			}
		}
		raw, err := json.Marshal(out)
		if err != nil {
			return "", err
		}
		return string(raw), nil
	}

	d.handlers["skill_read"] = func(_ context.Context, args json.RawMessage) (string, error) {
		var req struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(args, &req); err != nil {
			return "", fmt.Errorf("skill_read: %w", err)
		}
		if !allowed(req.Name) {
			return "", fmt.Errorf("skill %q not found", req.Name)
		}
		sk, found, err := store.SkillGet(req.Name)
		if err != nil {
			return "", err
		}
		if !found {
			return "", fmt.Errorf("skill %q not found", req.Name)
		}
		return sk.Content, nil
	}

	d.handlers["skill_write"] = func(_ context.Context, args json.RawMessage) (string, error) {
		var req struct {
			Name        string   `json:"name"`
			Description string   `json:"description"`
			Tags        []string `json:"tags"`
			Content     string   `json:"content"`
		}
		if err := json.Unmarshal(args, &req); err != nil {
			return "", fmt.Errorf("skill_write: %w", err)
		}
		if req.Name == "" {
			return "", fmt.Errorf("skill_write: name is required")
		}
		if existing, found, err := store.SkillGet(req.Name); err != nil {
			return "", err
		} else if found && memory.SkillSourceImmutable(existing.Source) {
			return "", fmt.Errorf("skill %q is a %s skill and cannot be overwritten; it is owned by its source file", req.Name, existing.Source)
		}
		if err := store.SkillUpsert(memory.Skill{
			Name:        req.Name,
			Description: req.Description,
			Tags:        req.Tags,
			Content:     req.Content,
			Source:      memory.SkillSourceAgent,
		}); err != nil {
			return "", err
		}
		embedSkill(req.Name, req.Description)
		return "ok", nil
	}

	d.handlers["skill_modify"] = func(_ context.Context, args json.RawMessage) (string, error) {
		var req struct {
			Name        string   `json:"name"`
			Description string   `json:"description"`
			Tags        []string `json:"tags"`
			Content     string   `json:"content"`
		}
		if err := json.Unmarshal(args, &req); err != nil {
			return "", fmt.Errorf("skill_modify: %w", err)
		}
		existing, found, err := store.SkillGet(req.Name)
		if err != nil {
			return "", err
		}
		if !found {
			return "", fmt.Errorf("skill %q not found", req.Name)
		}
		if memory.SkillSourceImmutable(existing.Source) {
			return "", fmt.Errorf("skill %q is a %s skill and cannot be modified; it is owned by its source file", req.Name, existing.Source)
		}
		// Merge: keep existing values where new ones are not provided.
		if req.Description != "" {
			existing.Description = req.Description
		}
		if len(req.Tags) > 0 {
			existing.Tags = req.Tags
		}
		if req.Content != "" {
			existing.Content = req.Content
		}
		existing.Source = memory.SkillSourceAgent
		if err := store.SkillUpsert(existing); err != nil {
			return "", err
		}
		embedSkill(existing.Name, existing.Description)
		return "ok", nil
	}
}
