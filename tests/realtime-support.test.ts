import { afterEach, describe, expect, it, vi } from "vitest";

import { detectRealtimeSupport } from "@/app/components/voice-agent/realtime";

afterEach(() => {
  vi.unstubAllGlobals();
});

function installSupportedBrowser() {
  vi.stubGlobal("RTCPeerConnection", class {});
  vi.stubGlobal("RTCDataChannel", class {});
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: async () => ({}) },
  });
  vi.stubGlobal("window", {
    isSecureContext: true,
    location: { hostname: "localhost" },
  });
}

describe("browser capability matrix for Realtime", () => {
  it("falls back cleanly on browsers without WebRTC", () => {
    vi.stubGlobal("window", { isSecureContext: true, location: { hostname: "localhost" } });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({}) } });
    const support = detectRealtimeSupport();
    expect(support.supported).toBe(false);
    expect(support.reason).toContain("WebRTC is not supported");
  });

  it("rejects insecure non-localhost contexts", () => {
    installSupportedBrowser();
    vi.stubGlobal("window", {
      isSecureContext: false,
      location: { hostname: "voice.example.com" },
    });
    const support = detectRealtimeSupport();
    expect(support.supported).toBe(false);
    expect(support.reason).toContain("HTTPS");
  });

  it("accepts a supported secure browser", () => {
    installSupportedBrowser();
    expect(detectRealtimeSupport()).toEqual({ supported: true });
  });
});
