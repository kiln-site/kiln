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

Platform administrators can scope a value to [tagged Apps](/tags). Add the tag before linking the variable. For instance references, a matching group takes priority, then a shared tag, then the same Relay. Kiln still requires approval of the exact source. A change in tags never redirects a saved reference.

## Rotate a secret

Under **Environment → Variables**, choose **Every deploy** for a live reference. Turning off **Update on every deploy** pins an encrypted copy. **Paste once** writes plain text. Rotate both kinds of copies separately.

Review usage, update the saved value and redeploy consumers. Test before retiring the old credential.
