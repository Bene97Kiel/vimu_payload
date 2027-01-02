# Claude Code

This project uses the Payload CMS skill at `.claude/skills/payload/`.
Start with `.claude/skills/payload/SKILL.md` for a quick reference, then see `.claude/skills/payload/reference/` for detailed docs.

## Architecture

Read `architecture/ARCHITECTURE.md` before planning, recommending or implementing changes. It documents how this Payload backend, the Flutter collector app and storage fit together, plus the known risks and next steps. `architecture/vimu-system-overview.excalidraw` (apps, backend and stores) and `architecture/vimu-system-architecture.excalidraw` (components) are the matching diagrams.

- Plans and recommendations should fit the architecture described there, or say explicitly where and why they depart from it.
- When a change alters the architecture (collections, access rules, endpoints, auth, storage, app integration), update `ARCHITECTURE.md` in the same change and note if the diagrams need updating.
- Use the vocabulary in `GLOSSARY.md` (Scan, Rendition, Game asset, Preview, Poster, UserValuable, Grant, Owner).
- Respect the decisions in `docs/adr/`. Planned work on Scan storage and delivery is specified in `architecture/scan-storage-spec.md` and not implemented yet.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for Bene97Kiel/vimu_payload, used through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
