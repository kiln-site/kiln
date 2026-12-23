import { createFileRoute } from "@tanstack/react-router"

import {
  ContactEmail,
  LegalList,
  LegalPage,
  LegalSection,
} from "~/components/legal-page"
import { pageHead } from "~/lib/seo"

export const Route = createFileRoute("/privacy")({
  head: ({ matches }) =>
    pageHead({
      description:
        "What Hearth, Kiln's web panel, handles, what telemetry Kiln sends QuartzDev, how to turn it off, and who to contact about your data.",
      matches,
      path: "/privacy",
      title: "Privacy Policy | Kiln",
    }),
  component: PrivacyRoute,
})

function PrivacyRoute() {
  return (
    <LegalPage title="Privacy Policy" updated="December 23, 2026">
      <LegalSection title="What Hearth handles">
        <p>
          Hearth processes the information needed to authenticate users and
          operate the control plane. Depending on your deployment, this can
          include:
        </p>
        <LegalList>
          <li>account details such as your name, email, and session data;</li>
          <li>Relay settings, encrypted Relay credentials, and permissions;</li>
          <li>instance metadata, resource state, and operational errors; and</li>
          <li>
            server files, console output, and commands when you request those
            features.
          </li>
        </LegalList>
      </LegalSection>

      <LegalSection title="How we use it">
        <p>
          We use this information to sign users in, enforce permissions,
          connect to Relays, deliver commands, show server state, send required
          account messages, and protect the panel from misuse.
        </p>
      </LegalSection>

      <LegalSection title="Sharing and external services">
        <p>
          Hearth shares data only as needed to provide the requested feature or
          operate the deployment. This can include the database, email
          delivery, hosting infrastructure, and the Relay or node operator
          configured for your panel.
        </p>
        <p>
          QuartzDev does not sell or rent your data, including telemetry and
          website analytics, and does not share it with advertisers or data
          brokers.
        </p>
        <p>
          If you choose to share a log, Hearth sends the selected or latest log
          to mclo.gs and gives you its link. Review that service’s policy before
          sharing sensitive content. Links to Discord, GitHub, and other
          services are third-party destinations.
        </p>
      </LegalSection>

      <LegalSection title="Telemetry from Kiln installations">
        <p>
          Official Kiln images and the install script send operational telemetry
          to QuartzDev by default. It goes to an observability stack QuartzDev
          runs itself, not to a third-party analytics service, and helps us find
          errors and see how Kiln is used. It is tied to a random installation
          ID rather than to you, but everything from one installation can be
          linked together. It includes:
        </p>
        <LegalList>
          <li>
            a random installation ID (or a one-way pseudonym of one you set),
            Kiln’s version, its runtime, and whether
            it is a production, development, or test deployment;
          </li>
          <li>
            how Kiln was installed and proxied, and each Relay’s operating
            system, CPU architecture, Docker version and edition, bucketed CPU
            count and memory, and the name given to it in Hearth;
          </li>
          <li>
            error reports with their messages and stack traces, sampled traces
            of operations, and resource usage metrics;
          </li>
          <li>
            update outcomes and channels, and periodic counts of Relays, users,
            and instances of each kind, which features are on, which catalog
            Bricks are used (custom Bricks only as “custom”), and setup
            milestones; and
          </li>
          <li>
            the install script’s progress (each step it finishes, the step it
            stopped at, or that it finished) with the operating system,
            architecture, options chosen, script version, a random ID for that
            run, and the installation ID once there is one.
          </li>
        </LegalList>
        <p>
          We do not intentionally collect names, email addresses, hostnames,
          domains, IP addresses, file paths, setting values, custom Brick names,
          file contents, console output, or other free text, apart from a
          Relay’s name. Error messages and traces can occasionally contain such
          details, and we work to keep them out. kiln.site counts install script
          downloads by client type, such as curl or a browser, without storing
          IP addresses.
        </p>
        <p>
          To install Kiln without any telemetry, run the install script with{" "}
          <code className="font-mono">--no-telemetry</code>: the script then
          sends nothing and turns telemetry off in the Kiln it installs. On an
          existing installation, set{" "}
          <code className="font-mono">DO_NOT_TRACK=1</code> or{" "}
          <code className="font-mono">OTEL_SDK_DISABLED=true</code> to stop it,
          or point{" "}
          <code className="font-mono">OTEL_EXPORTER_OTLP_ENDPOINT</code> at your
          own collector to send it there instead. We keep telemetry only as
          long as it helps us fix and improve Kiln. Kiln built from source, and other distributions of it, send
          nothing to QuartzDev unless configured to. See the{" "}
          <a href="https://github.com/kiln-site/kiln/blob/main/docs/telemetry.md">
            telemetry reference
          </a>{" "}
          for every detail.
        </p>
      </LegalSection>

      <LegalSection title="Cookies, retention, and security">
        <p>
          Hearth uses essential session cookies and a small preference cookie;
          it does not need advertising cookies to operate. Account, Relay, and
          operational records are retained according to the deployment’s
          storage and backup practices. Relay credentials are encrypted at rest
          with the application secret, but no internet service can promise
          perfect security.
        </p>
        <p>
          This website uses self-hosted, cookieless web analytics to count page
          visits and copies of the install command, and to measure how quickly
          pages load and respond. It does not set tracking cookies.
        </p>
      </LegalSection>

      <LegalSection title="Your choices">
        <p>
          You can stop using Hearth, remove connected Relays through an
          authorized administrator, turn off telemetry, and avoid optional
          sharing such as mclo.gs uploads. For account or data requests, email
          QuartzDev at <ContactEmail />. If someone else runs your panel,
          contact them too.
        </p>
      </LegalSection>

      <LegalSection title="Updates">
        <p>
          We may update this Privacy Policy as Hearth changes. The effective date
          above identifies the current version. Questions can be sent to{" "}
          <ContactEmail />.
        </p>
      </LegalSection>
    </LegalPage>
  )
}
