// The Things Stack uplink payload formatter for frtag3 LoRaWAN reports.
//
// Paste into the TTN console: Applications > <app> > Payload formatters >
// Uplink > Formatter type "Custom Javascript formatter".
//
// For looking at traffic in the console only. tagexplore-web decodes
// frm_payload itself (apps/api/src/ingest/ttn.ts) and ignores
// decoded_payload, so a mistake here cannot corrupt stored data.
//
// Payload, FPort 1, big endian, 8 or 20 bytes
// (frtag3 fr_app/Worker/LoRaWan/LoRaWan.h):
//   [0..3]   deviceId  uint32  mesh/LoRa id
//   [4..5]   batMv     uint16
//   [6]      flags     bit0 STILL (1 = still), bit1 GPS_VALID
//   [7]      fwPatch   uint8
//   [8..11]  lat       int32 microdegrees  } only when GPS_VALID
//   [12..15] lon       int32 microdegrees  }
//   [16..19] gpsAgeS   uint32              }
function decodeUplink(input) {
  var b = input.bytes;
  if (input.fPort !== 1) {
    return { data: {}, warnings: ['Not a report (FPort ' + input.fPort + ')'], errors: [] };
  }
  if (b.length !== 8 && b.length !== 20) {
    return { errors: ['Report is ' + b.length + ' bytes; expected 8 or 20'] };
  }

  function u32(i) {
    return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  }
  function i32(i) {
    return (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
  }
  function hex(n, width) {
    var s = n.toString(16).toUpperCase();
    while (s.length < width) s = '0' + s;
    return s;
  }

  var deviceId = u32(0);
  var flags = b[6];
  var gpsValid = (flags & 0x02) !== 0;
  var data = {
    // Also the id tagexplore-web stores and whitelists the tag as.
    deviceId: hex(deviceId, 8),
    batMv: (b[4] << 8) | b[5],
    still: (flags & 0x01) !== 0,
    gpsValid: gpsValid,
    fwPatch: b[7],
  };

  var warnings = [];
  if (gpsValid !== (b.length === 20)) warnings.push('GPS_VALID flag disagrees with the payload length');
  if (gpsValid && b.length === 20) {
    data.lat = i32(8) / 1e6;
    data.lon = i32(12) / 1e6;
    data.gpsAgeS = u32(16);
  }

  return { data: data, warnings: warnings, errors: [] };
}
