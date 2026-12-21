# Slice 02

- responsable: gentle-ai-worker
- specs: S2, S6, S8
- base: slice 00 — acumulativo; aplicar los directorios 01, 02 y 03 en orden sobre e6a441d deja el árbol idéntico al worktree resultante
- archivos: versiones completas de los archivos tocados por este slice (no parches)

## numstat

```text
81	14	extensions/session-monitor.ts
93	0	tests/session-monitor-progress.test.ts
```

## Commit

```text
fix(monitor): route only to live orchestrators and stop the liveness oracle

Spec: odd/tasks/consultivos.md, S2, S6, S8
Risk: item 3 (changes orchestrator routing, lease heartbeats and lease pruning for every watched session)
```
