// The name a device gets until its owner picks one. It is sent to the other device while pairing, so it carries no
// user information: the product and the kind of device only.

export function defaultDeviceName(ua: string = globalThis.navigator.userAgent): string {
  const kind = ua.includes("iPhone")
    ? "iPhone"
    : ua.includes("iPad")
      ? "iPad"
      : ua.includes("Android")
        ? "Android"
        : ua.includes("Windows")
          ? "Windows"
          : ua.includes("Macintosh") || ua.includes("Mac OS X")
            ? "Mac"
            : ua.includes("Linux") || ua.includes("X11")
              ? "Linux"
              : null;
  return kind ? `Postapad on ${kind}` : "Postapad";
}
