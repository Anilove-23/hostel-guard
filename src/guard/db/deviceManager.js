import { getDeviceFingerprint } from '../../utils/fingerprint.js';
import guardDb from './database.js';

const STORAGE_KEYS = {
  DEVICE_ID: 'guard_device_id',
  DEVICE_TOKEN: 'guard_device_token',
  DEVICE_NAME: 'guard_device_name',
  GATE: 'guard_gate_location',
  PHONE: 'guard_phone',
  STATUS: 'guard_device_status',
  GUARD_TYPE: 'guard_type',          // 'MAIN_GATE' | 'HOSTEL_GATE'
  HOSTEL_NAME: 'guard_hostel_name',  // e.g. 'Kailash Boys Hostel'
  HOSTEL_ID: 'guard_hostel_id'
};

const isRenderHost = typeof window !== 'undefined' && window.location.hostname.includes('onrender.com');
const DEFAULT_URL = isRenderHost ? 'https://hostel-backend-cveq.onrender.com' : 'http://localhost:4000';
const BASE_URL = (import.meta.env.VITE_API_URL || DEFAULT_URL).replace(/\/$/, '');

export const deviceManager = {
  /**
   * Check if device has stored credentials locally
   */
  isDeviceConfigured() {
    return Boolean(
      localStorage.getItem(STORAGE_KEYS.DEVICE_ID) &&
      localStorage.getItem(STORAGE_KEYS.DEVICE_TOKEN)
    );
  },

  /**
   * Get all stored device info
   */
  getDeviceInfo() {
    return {
      deviceId: localStorage.getItem(STORAGE_KEYS.DEVICE_ID),
      deviceToken: localStorage.getItem(STORAGE_KEYS.DEVICE_TOKEN),
      deviceName: localStorage.getItem(STORAGE_KEYS.DEVICE_NAME) || 'Guard Terminal',
      gate: localStorage.getItem(STORAGE_KEYS.GATE) || 'Main Gate',
      phone: localStorage.getItem(STORAGE_KEYS.PHONE) || '',
      status: localStorage.getItem(STORAGE_KEYS.STATUS) || 'PENDING_ACTIVATION',
      guardType: localStorage.getItem(STORAGE_KEYS.GUARD_TYPE) || 'MAIN_GATE',
      hostelName: localStorage.getItem(STORAGE_KEYS.HOSTEL_NAME) || '',
      hostelId: localStorage.getItem(STORAGE_KEYS.HOSTEL_ID) || ''
    };
  },

  /**
   * Returns 'MAIN_GATE' or 'HOSTEL_GATE'
   */
  getGuardType() {
    return localStorage.getItem(STORAGE_KEYS.GUARD_TYPE) || 'MAIN_GATE';
  },

  /**
   * Get HTTP headers for guard requests (always uses live hardware fingerprint)
   */
  async getAuthHeaders() {
    const { deviceId, deviceToken } = this.getDeviceInfo();
    const fpHash = (await getDeviceFingerprint()).fingerprintHash;

    return {
      'x-device-id': deviceId || '',
      'x-device-token': deviceToken || '',
      'x-device-fingerprint': fpHash || ''
    };
  },

  /**
   * Save successful activation payload
   */
  saveDeviceCredentials({ device_id, device_token, device_name, gate, phone, status, guard_type, hostel_id, hostel_name }) {
    localStorage.setItem(STORAGE_KEYS.DEVICE_ID, device_id);
    localStorage.setItem(STORAGE_KEYS.DEVICE_TOKEN, device_token);
    if (device_name) localStorage.setItem(STORAGE_KEYS.DEVICE_NAME, device_name);
    if (gate) localStorage.setItem(STORAGE_KEYS.GATE, gate);
    if (phone) localStorage.setItem(STORAGE_KEYS.PHONE, phone);
    if (status) localStorage.setItem(STORAGE_KEYS.STATUS, status);
    localStorage.removeItem('guard_fingerprint_hash');
    localStorage.setItem(STORAGE_KEYS.GUARD_TYPE, guard_type || 'MAIN_GATE');
    if (hostel_id) localStorage.setItem(STORAGE_KEYS.HOSTEL_ID, hostel_id);
    else localStorage.removeItem(STORAGE_KEYS.HOSTEL_ID);
    if (hostel_name) localStorage.setItem(STORAGE_KEYS.HOSTEL_NAME, hostel_name);
    else localStorage.removeItem(STORAGE_KEYS.HOSTEL_NAME);

    // Wipe old caches on activation
    localStorage.removeItem('hostel_guard_last_sync_at');
    localStorage.removeItem('guard_last_sync_at');
    localStorage.removeItem('hostel_guard_last_hostel_id');
    guardDb.hostel_outpasses.clear().catch(() => {});
    guardDb.outpasses.clear().catch(() => {});
  },

  /**
   * Clear device binding (logout / reset)
   */
  clearDeviceBinding() {
    Object.values(STORAGE_KEYS).forEach(key => localStorage.removeItem(key));
    localStorage.removeItem('guard_fingerprint_hash');
    localStorage.removeItem('hostel_guard_last_sync_at');
    localStorage.removeItem('guard_last_sync_at');
    localStorage.removeItem('hostel_guard_last_hostel_id');
    guardDb.hostel_outpasses.clear().catch(() => {});
    guardDb.outpasses.clear().catch(() => {});
    guardDb.action_logs.clear().catch(() => {});
    guardDb.hostel_action_logs.clear().catch(() => {});
  },

  /**
   * Activate device with Phone + Activation Code
   */
  async activateDevice(phone, activationCode) {
    const fp = await getDeviceFingerprint(true);

    const response = await fetch(`${BASE_URL}/api/guard/device/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phone.trim(),
        activation_code: activationCode.trim().toUpperCase(),
        fingerprint_hash: fp.fingerprintHash,
        device_info: fp.deviceInfo
      })
    });

    const data = await response.json();

    if (!response.ok || !data.success) {
      throw new Error(data.message || data.error || 'Failed to activate device');
    }

    const payload = data.data || data;
    this.saveDeviceCredentials({
      device_id: payload.device_id,
      device_token: payload.device_token,
      device_name: payload.device_name,
      gate: payload.gate,
      phone: payload.phone,
      status: payload.status || 'ACTIVE',
      guard_type: payload.guard_type || 'MAIN_GATE',
      hostel_id: payload.hostel_id || null,
      hostel_name: payload.hostel_name || null
    });

    return payload;
  },

  /**
   * Verify device status with server using live hardware fingerprint
   */
  async verifyWithServer() {
    const { deviceId, deviceToken, hostelId: prevHostelId, guardType: prevGuardType } = this.getDeviceInfo();
    if (!deviceId || !deviceToken) {
      return { isValid: false, reason: 'NO_CREDENTIALS', message: 'Terminal is not activated' };
    }

    const fp = await getDeviceFingerprint();
    const fpHashToSend = fp.fingerprintHash;

    try {
      const response = await fetch(`${BASE_URL}/api/guard/device/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: deviceId,
          device_token: deviceToken,
          fingerprint_hash: fpHashToSend
        })
      });

      const data = await response.json();
      const payload = data.data || data;

      if (payload.isValid) {
        const nextHostelId = payload.hostel_id || '';
        const nextGuardType = payload.guard_type || 'MAIN_GATE';
        // If assigned hostel or guard type changed on the server, clear local cache for fresh sync
        if (nextHostelId !== (prevHostelId || '') || nextGuardType !== (prevGuardType || 'MAIN_GATE')) {
          localStorage.removeItem('hostel_guard_last_sync_at');
          localStorage.removeItem('guard_last_sync_at');
          guardDb.hostel_outpasses.clear().catch(() => {});
          guardDb.outpasses.clear().catch(() => {});
        }

        if (payload.device_name) localStorage.setItem(STORAGE_KEYS.DEVICE_NAME, payload.device_name);
        if (payload.gate) localStorage.setItem(STORAGE_KEYS.GATE, payload.gate);
        localStorage.setItem(STORAGE_KEYS.STATUS, payload.status || 'ACTIVE');
        localStorage.setItem(STORAGE_KEYS.GUARD_TYPE, nextGuardType);
        if (payload.hostel_id) localStorage.setItem(STORAGE_KEYS.HOSTEL_ID, payload.hostel_id);
        else localStorage.removeItem(STORAGE_KEYS.HOSTEL_ID);
        if (payload.hostel_name) localStorage.setItem(STORAGE_KEYS.HOSTEL_NAME, payload.hostel_name);
        else localStorage.removeItem(STORAGE_KEYS.HOSTEL_NAME);
      }

      return payload;
    } catch (err) {
      console.warn('Server verification offline/failed:', err.message);
      // If offline, allow optimistic operation if credentials exist
      return {
        isValid: true,
        offline: true,
        message: 'Offline mode active'
      };
    }
  }
};

export default deviceManager;
