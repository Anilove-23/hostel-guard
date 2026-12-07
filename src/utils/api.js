import { getDeviceFingerprint } from "./fingerprint.js";

const isRenderHost = typeof window !== "undefined" && window.location.hostname.includes("onrender.com");
const DEFAULT_URL = isRenderHost ? "https://hostel-backend-cveq.onrender.com" : "http://localhost:4000";
const BASE_URL = (import.meta.env.VITE_API_URL || DEFAULT_URL).replace(/\/$/, "");

export async function apiFetch(
  endpoint,
  options = {}
) {
  const role = localStorage.getItem("role");

  // Retrieve Guard Device credentials and live hardware fingerprint
  const deviceId = localStorage.getItem("guard_device_id") || "";
  const deviceToken = localStorage.getItem("guard_device_token") || "";
  const fp = await getDeviceFingerprint();
  const fingerprintHash = fp?.fingerprintHash || "";

  const response = await fetch(
    `${BASE_URL}${endpoint}`,
    {
      ...options,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        role: role || "",
        "x-device-id": deviceId,
        "x-device-token": deviceToken,
        "x-device-fingerprint": fingerprintHash,
        ...(options.headers || {}),
      },
    }
  );

  const text = await response.text();

  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error("Invalid server response");
  }

  if (!response.ok) {
    const err = new Error(
      data.message || data.error || "Request failed"
    );
    err.data = data;
    err.status = response.status;

    // Dispatch global event if device is revoked, reset, mismatched, or invalid
    const errReason = data?.reason || "";
    const errMsg = (data.message || data.error || "").toLowerCase();
    let derivedReason = errReason;
    if (!derivedReason) {
      if (errMsg.includes("deactivated/revoked") || errMsg.includes("disabled by the chief warden")) derivedReason = "DEVICE_REVOKED";
      else if (errMsg.includes("not yet activated") || errMsg.includes("complete activation")) derivedReason = "PENDING_ACTIVATION";
      else if (errMsg.includes("fingerprint does not match")) derivedReason = "FINGERPRINT_MISMATCH";
      else if (errMsg.includes("invalid device session")) derivedReason = "TOKEN_MISMATCH";
      else if (errMsg.includes("unrecognized device")) derivedReason = "DEVICE_NOT_FOUND";
      else if (errMsg.includes("device credentials missing")) derivedReason = "NO_CREDENTIALS";
    }

    const isDeviceAuthFailure =
      [401, 403].includes(response.status) &&
      ["DEVICE_REVOKED", "PENDING_ACTIVATION", "TOKEN_MISMATCH", "DEVICE_NOT_FOUND", "FINGERPRINT_MISMATCH", "NO_CREDENTIALS"].includes(derivedReason);

    if (isDeviceAuthFailure) {
      window.dispatchEvent(new CustomEvent("guard-device-auth-error", { detail: { ...data, reason: derivedReason } }));
    }

    throw err;
  }

  return data;
}
