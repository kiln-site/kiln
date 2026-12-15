# Add a Relay

Connect another machine to the same Hearth.

## Pair the machine

1. In **Infrastructure → Relays**, choose **Add Relay**.
2. Copy the command and run it on the new machine. Keep the join link private.
3. Compare the fingerprint in Hearth with the one printed on that machine. If they match, choose **Add Relay**.

```walkthrough
add-relay
```

A code lasts 30 minutes. **New command** retires the old one. For a running, unpaired Relay, use **Pairing link**.

## Verify the connection

```sh
kiln relays list
kiln relay info '<relay-id>' --instances
```

Look for the new name and available memory. For CLI pairing, use the account that started it. The first command only shows the Relay. Compare the fingerprint with the installer’s output before running the second.

```sh
kiln relays confirm '<join-id>'
kiln relays confirm '<join-id>' --fingerprint '<verified-fingerprint>'
```

## Choose a route

The Relay connects out to Hearth, then looks for a public route. Append `--proxy hearth` to keep the outbound connection. Use `--proxy traefik` to try HTTPS on 80 and 443 from the start. Workload [ports](/ports) are separate.

If pairing stalls, check that the machine can reach the [Hearth URL](/settings). See [connection errors](/troubleshooting).
