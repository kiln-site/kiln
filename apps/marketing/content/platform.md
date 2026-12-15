# Manage Hearth

Inspect and repair the services that run Kiln.

## Check services

Open **Kiln → Info** as a platform administrator. Check Hearth, MySQL, Valkey and the proxy. Use **Logs** to inspect one service at a time.

A platform Relay checks its services every 30 seconds. **Repair** runs that check immediately. **Restart** interrupts the selected service. For services marked as externally managed, use the deployment tool that created them.

## Work from the host

If Hearth is unavailable, check the platform Relay on its host. This example uses the default container name.

```sh
docker exec kiln-relay kiln-relay platform status
```

Check the installation ID and service states. For a missing service, run `platform repair` in the same way, then check status again. For a missing data volume, use the [recovery procedure](https://github.com/kiln-site/kiln/blob/main/docs/self-hosting.md#recovery).

## Export platform data

Under **Info → Data**, save an SQL export privately. An import replaces all rows and requires an unchanged export from the same version, up to 32 MB, and a Kiln backup from the past day.

Under **Kiln → Info → Security**, save your recovery code in a password manager. Keep a [platform bundle](/restore) and the recovery code separately. Back up workload data too.
