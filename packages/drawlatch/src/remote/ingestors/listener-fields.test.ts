/**
 * Every listener schema field must reach the running listener (or be marked
 * informational): a field that maps to nothing is a setting that reports
 * success and does nothing, and for a filter, fails open.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { ListenerConfigField } from '../../shared/config.js';
import type { ListenerConfigSchema } from '../../shared/listener-config.js';
import {
  applyConnectionFloor,
  effectiveOverrides,
  listenerFieldEffects,
  overridesFromParams,
  shadowedParams,
} from './listener-fields.js';
import { IngestorManager } from './manager.js';
import type { IngestorConfig } from './types.js';

const CONNECTIONS = fileURLToPath(new URL('../../connections', import.meta.url));

interface Template {
  file: string;
  ingestor?: IngestorConfig;
  listenerConfig?: ListenerConfigSchema;
}

function templates(): Template[] {
  const out: Template[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.json')) {
        out.push({
          file: path.relative(CONNECTIONS, p),
          ...(JSON.parse(fs.readFileSync(p, 'utf-8')) as object),
        });
      }
    }
  };
  walk(CONNECTIONS);
  return out;
}

describe('listener schema fields', () => {
  const withListeners = templates().filter((t) => t.listenerConfig && t.ingestor);

  it('finds the templates', () => {
    expect(withListeners.length).toBeGreaterThan(5);
  });

  for (const t of withListeners) {
    for (const field of t.listenerConfig!.fields) {
      it(`${t.file}: ${field.key} has an effect or is informational`, () => {
        expect(listenerFieldEffects(field, t.ingestor!)).not.toEqual([]);
      });
    }
  }

  it('every template field marked as an override really changes the merged config', () => {
    const sample: Record<string, unknown> = {
      eventFilter: ['x-event'],
      guildIds: ['g'],
      channelIds: ['c'],
      userIds: ['u'],
      intents: 7,
      intervalMs: 123_456,
      bufferSize: 42,
    };
    for (const t of withListeners) {
      for (const field of t.listenerConfig!.fields) {
        if (!listenerFieldEffects(field, t.ingestor!).includes('override')) continue;
        const target = field.overrideKey ?? field.key;
        const params = { [field.key]: sample[target] };
        const { overrides, problems } = effectiveOverrides(
          { params },
          t.listenerConfig!.fields,
          t.ingestor!.type,
        );
        expect(problems).toEqual([]);
        if (target === 'bufferSize') {
          // Passed to the factory, not part of the protocol config.
          expect(overrides?.bufferSize).toBe(42);
          continue;
        }
        const merged = IngestorManager.mergeIngestorConfig(t.ingestor!, overrides);
        const block = (merged.websocket ?? merged.webhook ?? merged.poll) as Record<
          string,
          unknown
        >;
        expect(block[target], `${t.file}: ${field.key}`).toEqual(sample[target]);
      }
    }
  });
});

describe('overridesFromParams', () => {
  const fields: ListenerConfigField[] = [
    { key: 'eventFilter', label: 'Events', type: 'multiselect' },
    { key: 'bufferSize', label: 'Buffer', type: 'number' },
    { key: 'intervalMs', label: 'Interval', type: 'number' },
  ];

  it('promotes only overrides the listener type honours', () => {
    expect(
      overridesFromParams({ eventFilter: ['push'], intervalMs: 9000 }, fields, 'webhook'),
    ).toEqual({
      overrides: { eventFilter: ['push'] },
      problems: [],
      warnings: [],
    });
  });

  it('clamps the buffer size and inherits on a cleared value', () => {
    expect(
      overridesFromParams({ bufferSize: 1e9, eventFilter: [] }, fields, 'webhook').overrides,
    ).toEqual({
      bufferSize: 1000,
    });
  });

  it('reports a value of the wrong type instead of dropping it', () => {
    expect(overridesFromParams({ eventFilter: 'push' }, fields, 'webhook').problems).toEqual([
      'eventFilter must be a list of strings',
    ]);
  });

  it('lets the operator top-level override win over a param, and reports the shadowing', () => {
    const overrides = { eventFilter: ['push'], params: { eventFilter: ['issues', 'push'] } };
    expect(effectiveOverrides(overrides, fields, 'webhook').overrides?.eventFilter).toEqual([
      'push',
    ]);
    expect(shadowedParams(overrides, fields, 'webhook', ['eventFilter'])).toEqual(['eventFilter']);
  });
});

describe('applyConnectionFloor', () => {
  it("gives an instance without a filter the connection's", () => {
    expect(applyConnectionFloor({}, { eventFilter: ['push'] })).toEqual({
      overrides: { eventFilter: ['push'] },
    });
    expect(applyConnectionFloor(undefined, { guildIds: ['g'] })).toEqual({
      overrides: { guildIds: ['g'] },
    });
  });

  it("intersects an instance filter with the connection's", () => {
    expect(
      applyConnectionFloor({ eventFilter: ['issues', 'push'] }, { eventFilter: ['push', 'fork'] }),
    ).toEqual({ overrides: { eventFilter: ['push'] } });
  });

  it("refuses an instance filter disjoint from the connection's (empty would mean all)", () => {
    const result = applyConnectionFloor({ eventFilter: ['issues'] }, { eventFilter: ['push'] });
    expect('error' in result && result.error).toMatch(/shares nothing/);
  });

  it('ANDs intents, and leaves non-narrowing overrides alone', () => {
    expect(
      applyConnectionFloor(
        { intents: 0b111, bufferSize: 50 },
        { intents: 0b101, bufferSize: 10, intervalMs: 9000 },
      ),
    ).toEqual({ overrides: { intents: 0b101, bufferSize: 50 } });
  });
});

describe('a number param of the wrong type', () => {
  it('is a warning, not a refusal, and falls back to the template', () => {
    const fields: ListenerConfigField[] = [{ key: 'bufferSize', label: 'B', type: 'number' }];
    const result = overridesFromParams({ bufferSize: 'big' }, fields, 'webhook');
    expect(result.problems).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.overrides).toEqual({});
  });
});
