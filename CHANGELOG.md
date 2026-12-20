# Changelog

## 0.1.0 — 2026-12-20

- Initial release: Web ↔ Desktop bidirectional plugin sync for DSH 0.3.0-rc.x.
- Durable shared outbox, three-way baseline planner, conflict resolutions, tombstones, protected/side-only policies, source risk guards.
- Official pluginManager-only mutations with pre-job backups, inverse-operation rollback and explicit last-batch rollback.
- Settings page, same-origin authenticated Host API, four agent tools and read-only CLI.
- Core and fake-pluginManager integration test suite.
- Automatic peer bootstrap (one-sided install materializes the bridge in the other profile) and robust Desktop argv profile detection.
