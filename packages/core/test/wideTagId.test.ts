import { describe, expect, it } from 'vitest';
import {
  formatTagId,
  isFotaPseudoTagId,
  isValidTagId,
  isWideTagId,
  normalizeTagId,
  parseLogText,
  parseTagIdList,
} from '@tagexplore/core';

/**
 * Tag ids are 1-4 characters (frtag2, 16-bit) or exactly 8 hex digits
 * (frtag3, 32-bit), and the two are never matched to each other — see
 * `domain/tagId.ts`.
 */

describe('formatTagId', () => {
  it('keeps a 16-bit id unpadded, as the firmware prints it', () => {
    expect(formatTagId(0xabcd)).toBe('ABCD');
    expect(formatTagId(0x3e1e)).toBe('3E1E');
    expect(formatTagId(0xd1e)).toBe('D1E');
    expect(formatTagId(0xffff)).toBe('FFFF');
  });

  it('zero-pads a 32-bit id to 8 digits', () => {
    expect(formatTagId(0x01a2abcd)).toBe('01A2ABCD');
    expect(formatTagId(0x10000)).toBe('00010000');
    expect(formatTagId(0xa1b2c3)).toBe('00A1B2C3');
    expect(formatTagId(0xffffffff)).toBe('FFFFFFFF');
  });

  it('refuses anything that is not a uint32', () => {
    expect(formatTagId(-1)).toBeNull();
    expect(formatTagId(0x1_0000_0000)).toBeNull();
    expect(formatTagId(1.5)).toBeNull();
  });
});

describe('normalizeTagId', () => {
  it('keeps a legacy 1-4 character id exactly, uppercased', () => {
    expect(normalizeTagId('abcd')).toBe('ABCD');
    expect(normalizeTagId('D1E')).toBe('D1E');
    expect(normalizeTagId(' 3e1e ')).toBe('3E1E');
  });

  it('pads a 5-8 digit hex id to the 8-digit wide form', () => {
    expect(normalizeTagId('01a2abcd')).toBe('01A2ABCD');
    expect(normalizeTagId('1A2ABCD')).toBe('01A2ABCD');
    expect(normalizeTagId('A1B2C3')).toBe('00A1B2C3');
    expect(normalizeTagId('10000')).toBe('00010000');
  });

  it('never turns an 8-digit id into a 4-digit one, or the reverse', () => {
    // A wide form with a zero high half would alias the legacy tag; no
    // frtag3 id has one.
    expect(normalizeTagId('0000ABCD')).toBeNull();
    expect(normalizeTagId('0ABCD')).toBeNull();
    // A legacy id is never padded up to a wide one.
    expect(normalizeTagId('ABCD')).not.toBe('0000ABCD');
  });

  it('rejects anything longer than 8 or non-hex past 4', () => {
    expect(normalizeTagId('101A2ABCD')).toBeNull();
    expect(normalizeTagId('01A2ABCG')).toBeNull();
    expect(normalizeTagId('')).toBeNull();
    expect(isValidTagId('ABCDE')).toBe(true);
    expect(isValidTagId('XYZXY')).toBe(false);
  });

  it('tells the two widths and the FOTA pseudo-ids apart', () => {
    expect(isWideTagId('01A2ABCD')).toBe(true);
    expect(isWideTagId('ABCD')).toBe(false);
    expect(isFotaPseudoTagId('F9000004')).toBe(true);
    expect(isFotaPseudoTagId('F9F9F9F9')).toBe(true);
    expect(isFotaPseudoTagId('01A2ABCD')).toBe(false);
    expect(isFotaPseudoTagId('F900')).toBe(false);
  });
});

describe('parseTagIdList with wide ids', () => {
  it('accepts both widths side by side, canonical and de-duplicated', () => {
    expect(parseTagIdList('3e1e 01a2abcd, ABCD 1A2ABCD')).toEqual({
      ids: ['3E1E', '01A2ABCD', 'ABCD'],
      invalid: [],
    });
  });

  it('refuses FOTA progress ids, zero-high-half wide ids and over-long ids', () => {
    expect(parseTagIdList('01A2ABCD F9000004 0000ABCD 123456789')).toEqual({
      ids: ['01A2ABCD'],
      invalid: ['F9000004', '0000ABCD', '123456789'],
    });
  });
});

describe('parseLogText with wide ids', () => {
  const LOG = [
    '*09:00:12(+02:00) Wed 22-Jul-2026 4010mV',
    '---------------------------------',
    'Tag Discovery (advanced) primary v2.4.0:',
    'DeviceId,Hops,Wave,RSSI,BatMv,Move,Lat,Lon,FwPatch,RssiSrc',
    '',
    '01A2ABCD,1,1,-58,3765,1,-33930000,18860000,3,E20',
    // `%X` without padding: the same frtag3 tag family, leading zero dropped.
    '7C31234,2,2,-80,3700,0,0,0,3,1A2ABCD',
    // The legacy tag whose 16-bit id equals 01A2ABCD's low half.
    'ABCD,1,1,-70,3600,1,0,0,22,0',
    'F9000004,0,0,0,0,0,0,0,0,0',
    '',
    'Total devices discovered: 4',
    '---------------------------------',
  ].join('\n');
  const tags = parseLogText(LOG, 'UNIT_A')[0]?.tags ?? [];

  it('stores 8-digit ids, padding an unpadded one', () => {
    expect(tags.map((t) => t.id)).toEqual(['01A2ABCD', '07C31234', 'ABCD']);
  });

  it('keeps the wide tag and the legacy tag with the same low half apart', () => {
    expect(tags.find((t) => t.id === '01A2ABCD')).toMatchObject({ battery: 3765, lat: -33.93, lon: 18.86 });
    expect(tags.find((t) => t.id === 'ABCD')).toMatchObject({ battery: 3600, hasGps: false });
  });

  it('pads a wide link id so it names the stored tag', () => {
    expect(tags.find((t) => t.id === '07C31234')?.linkId).toBe('01A2ABCD');
    expect(tags.find((t) => t.id === '01A2ABCD')?.linkId).toBe('E20');
  });

  it('still drops the FOTA pseudo-device', () => {
    expect(tags.some((t) => t.id.startsWith('F9'))).toBe(false);
  });
});
