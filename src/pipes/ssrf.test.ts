import { describe, expect, it } from "bun:test";
import {
  ResponseTooLargeError,
  SsrfBlockedError,
  assertSafePublicUrl,
  isBlockedIp,
  safePublicFetch,
} from "./ssrf";

const publicDns = async () => ["93.184.216.34"];

describe("pipes SSRF guard", () => {
  it("blocks loopback, RFC1918, cloud metadata, and Tailscale CGNAT IPs", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.4",
      "192.168.1.50",
      "169.254.169.254",
      "100.64.0.1", // Tailscale CGNAT start
      "100.100.100.100", // Tailscale MagicDNS
      "100.127.255.254", // Tailscale CGNAT end
      "::1",
      "fe80::1",
      "fd7a:115c:a1e0::1", // Tailscale IPv6 ULA
      "::ffff:127.0.0.1",
    ]) {
      expect(isBlockedIp(ip)).toBe(true);
    }
    expect(isBlockedIp("93.184.216.34")).toBe(false);
    expect(isBlockedIp("1.1.1.1")).toBe(false);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);
  });

  it("rejects non-HTTPS, embedded credentials, and internal/tailnet hostnames", async () => {
    await expect(assertSafePublicUrl("http://example.com/feed.xml", publicDns)).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(assertSafePublicUrl("https://user:pass@example.com/feed.xml", publicDns)).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(assertSafePublicUrl("https://solenoid.home.arpa/feed", publicDns)).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(assertSafePublicUrl("https://elis-mac-studio.tailde1d78.ts.net/api", publicDns)).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(assertSafePublicUrl("https://host.lima.internal:8787/tavily", publicDns)).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("blocks a redirect hopping to a private or Tailscale IP", async () => {
    const dns = async (host: string) => (host === "public.example" ? ["93.184.216.34"] : ["100.64.1.9"]);
    const fakeFetch = (async () =>
      new Response(null, { status: 302, headers: { location: "https://internal.example/secret" } })) as unknown as typeof fetch;

    await expect(
      safePublicFetch("https://public.example/rss", { fetcher: fakeFetch, resolveDns: dns }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("rejects responses exceeding maxBytes", async () => {
    const bigBody = "x".repeat(2048);
    const fakeFetch = (async () => new Response(bigBody, { status: 200 })) as unknown as typeof fetch;

    await expect(
      safePublicFetch("https://public.example/rss", {
        fetcher: fakeFetch,
        resolveDns: publicDns,
        maxBytes: 512,
      }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});
