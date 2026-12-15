# Remote desktop

Open a Relay's graphical desktop from Hearth.

## Linux

Use an X11 session or X11 login screen with Relay host access enabled. Open Hearth over HTTPS and choose **Relay → Desktop**. The first session downloads the streamer image. Use a browser with H.264 WebCodecs support.

A Wayland-only session or headless machine has no supported desktop to display. Use **Terminal** instead.

## macOS

Enable **System Settings → General → Sharing → Screen Sharing** on the Mac. Open **Desktop** and sign in with a permitted Mac account. The Relay reaches Screen Sharing through Docker. Keep macOS current and never forward Screen Sharing port 5900. On OrbStack, Relay terminal access also gives access as the signed-in Mac user.

## End a session

Close the viewer when done and lock the host if needed. Desktop control requires Relay terminal permission. Treat that grant as host administrator access.
