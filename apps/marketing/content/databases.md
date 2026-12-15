# Connect a database

Give an App or game server a private database on the same Relay.

## Choose an engine

In **Infrastructure → Databases → Add Database**, select the Relay and a Brick. Choose PostgreSQL, MySQL or MariaDB for SQL, Redis or Valkey for key-value data.

```walkthrough
database
```

```sh
kiln databases create '<relay-id>' postgres --name scores-db --alias scores-db
kiln database info '<database-id>'
```

## Connect a client

Under **Network**, connect the consuming instance. You need access to both. A container that hasn't started joins when it starts or deploys.

```sh
kiln database connect '<database-id>' '<app-id>'
kiln database connections '<database-id>'
```

Set `DATABASE_URL` in the App's environment to `{{ scores-db.url }}` and approve the source. Redeploy. Test a read from the App. Network membership alone doesn't set credentials.

## Remove access

`kiln database disconnect <database-id> <app-id>` detaches the client immediately. Review [tunnels](/tunnels), public names and saved credentials separately. A first public name exposes the database to the internet.
