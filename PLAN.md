# Slice 01

- responsable: gentle-ai-worker
- specs: S1, S4, S5, S7, S9
- base: slice 00 (HEAD e6a441d) — acumulativo; aplicar los directorios 01, 02 y 03 en orden sobre e6a441d deja el árbol idéntico al worktree resultante
- archivos: versiones completas de los archivos tocados por este slice (no parches)

## numstat

```text
90	29	extensions/lib/idle-notice.ts
176	0	tests/session-monitor-progress.test.ts
```

## Commit

```text
fix(monitor): fence notice delivery and close notices on observed liveness

Spec: odd/tasks/consultivos.md, S1, S4, S5, S7, S9
Risk: item 3 (changes the shared notice store closure, delivery fencing and log cache used by every watched session)
```
