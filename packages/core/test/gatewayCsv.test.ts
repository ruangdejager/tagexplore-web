import { describe, expect, it } from 'vitest';
import { parseGatewayCsv, splitCsv } from '../src/domain/gatewayCsv.js';

describe('parseGatewayCsv', () => {
  it('reads the TTN gateway export, naming each by its label', () => {
    const csv = [
      'name,abel,latitude,longitude,gateway_id,customer',
      'LoRaWANGateway-00002,BHB,-23.57986038374343,30.143353785909653,zz2-mikrotik-0001-bhb-01,BertieVanZyl',
      'LoRaWANGateway-00023,Zaagkuil Tower,-23.561357847633282,30.150377631469723,-,BertieVanZyl',
      'LoRaWANGateway-00089,Karas Dates Koppie 01 Tower,-28.88991035343468,18.228435583602906,zz2-mikrotik-0088-karaskoppie-01,',
      '',
    ].join('\r\n');
    expect(parseGatewayCsv(csv)).toEqual({
      rows: [
        { line: 2, name: 'BHB', gatewayId: 'zz2-mikrotik-0001-bhb-01', lat: -23.57986038374343, lon: 30.143353785909653 },
        { line: 3, name: 'Zaagkuil Tower', gatewayId: null, lat: -23.561357847633282, lon: 30.150377631469723 },
        {
          line: 4,
          name: 'Karas Dates Koppie 01 Tower',
          gatewayId: 'zz2-mikrotik-0088-karaskoppie-01',
          lat: -28.88991035343468,
          lon: 18.228435583602906,
        },
      ],
      errors: [],
    });
  });

  it('falls back to the name column, and reports rows it cannot place', () => {
    const csv = 'Name,Lat,Lng\n"Mast, north",-33.9,18.8\nNo position,,\n,-33.1,18.1\n';
    expect(parseGatewayCsv(csv)).toEqual({
      rows: [{ line: 2, name: 'Mast, north', gatewayId: null, lat: -33.9, lon: 18.8 }],
      errors: ['Line 3 (No position): no usable latitude/longitude.', 'Line 4: no name.'],
    });
  });

  it('refuses a header without the needed columns', () => {
    expect(parseGatewayCsv('id,where\n1,2\n')).toEqual({ rows: [], errors: ['The header has no name, latitude, longitude column.'] });
  });
});

describe('splitCsv', () => {
  it('handles quotes, escaped quotes, a BOM and quoted newlines', () => {
    expect(splitCsv('﻿a,"b ""q""",c\n"x\ny",z\n')).toEqual([
      { line: 1, fields: ['a', 'b "q"', 'c'] },
      { line: 2, fields: ['x\ny', 'z'] },
    ]);
  });
});
