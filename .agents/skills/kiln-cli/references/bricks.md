# Bricks and GitHub sources

`kiln bricks list --kind app` lists single-App recipes. Use `--kind database`
or `--kind server` for the other supported kinds. Use Hearth for group
Bricks (Umami, WordPress and Observability) and Tailscale tunnels.

Check top-level `tags` and group member tags before installing as an
administrator. These create or reuse instance tags and can enroll instances
in schedules. Other installers get a warning and skip the defaults.
`metadata.keywords` and legacy `metadata.tags` are catalog
search terms only.

Read the ID, required
inputs, options, defaults and notes. Pass only declared keys as repeated
`--variable key=value` flags, and secrets as `key=value` lines through
`--variable-file -`. Generated credentials and sensitive defaults
are hidden. A repository with a Kiln file can create an App without a Brick.

`kiln sources list` shows GitHub connections and whether they're usable.
Verify the intended repository and default branch with
`kiln sources repos <source-id>`. If the repository is missing,
check the source installation and selected repositories on GitHub before
assuming access was denied. The CLI list is limited. A public repo still
needs an authorized GitHub source. When several sources are usable, pass
`--source <source-id>` explicitly. Never choose another person's connection
without approval. Install or adjust GitHub access in Hearth.
