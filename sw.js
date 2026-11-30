// snowPact service worker.
// Android Chrome only shows notifications from a website that has one of these.
// It doesn't need to do anything else.

// Tapping the notification opens (or switches back to) the snowPact page.
self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
            if (windows.length) return windows[0].focus();
            return self.clients.openWindow("/");
        })
    );
});
