# BURGONOMICS — Customer App Layer 0 Entrypoint

This application follows the **Interpretable Context Methodology (ICM)** (arXiv:2603.16021v2).

## In this repository

These documents ship with this clone and resolve from its root:

- [README.md](README.md) — frontend architecture, layer rules, verification commands
- [NATIVE-RELEASE.md](NATIVE-RELEASE.md) — native release inputs, secrets and store association
- [MAC_INSTRUCTIONS.txt](MAC_INSTRUCTIONS.txt) — Mac build / archive / IPA export guide
- [docs/customer-dependency-policy.md](docs/customer-dependency-policy.md) — dependency and toolchain policy

## Workspace-level only (not in this clone)

The parent Burgonomics workspace — the checkout that contains
`burgonomics-foundation-core/` — holds the factory-level documentation. It is
**not** part of this repository, so a standalone `git clone` of the customer app
cannot resolve those targets. They are listed as plain paths, not links, on
purpose:

- `../GEMINI.md` — global agent identity and rules
- `../CONTEXT.md` — task router and stage index (Layer 1)
- `../_config/` — global factory configuration (Layer 3)
- `../references/` — domain reference specs (Layer 3)
- `../stages/` — stages and working artifacts (Layer 2 & 4)

---

## 🚦 Mandatory Verification Gate

```bash
npx tsc --noEmit && npm run build
```
