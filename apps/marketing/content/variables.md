# Variables and secrets

Supply credentials at deploy time without committing them to Git.

## Save a value

In **Kiln → Info → Variables**, create `API_KEY`. Limit its scope and enter the value privately. Notes are visible and searchable.

```sh
kiln variables list
kiln app env list '<app-id>'
```

For a single App, use **Environment** or `kiln app env set <app-id> --file -` with protected stdin. Redeploy to apply changes.

## Reference a value

Use whole quoted values in your [Kiln file](/kiln-file). This example assumes the file declares a database named `main`.

```yaml
environment:
  API_KEY: "{{ var.API_KEY }}"
  DATABASE_URL: "{{ main.url }}"
  APP_URL: "{{ self.url }}"
```

Select the saved input during setup or add `--shared-variable API_KEY=<variable-id>` on create. For another instance, use its alias, such as `"{{ survival.host }}"`, and approve the exact source and field.

## Rotate a secret

Review usage, update the saved value, then redeploy consumers. Test before retiring the old credential. **Paste once** in Files writes a literal copy that needs separate rotation.
