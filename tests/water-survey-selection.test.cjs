const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
function extract(name, source = html) {
  const match = source.match(new RegExp(`^  function ${name}\\([^\\n]*\\n[\\s\\S]*?^  \\}`, 'm'));
  assert.ok(match, name);
  return match[0];
}

test('water survey exposes only recorded directions without losing suffixes', () => {
  const selected = { value: 'W-EXAMPLE' };
  const existing = { children: [], set innerHTML(value) { this.children = []; },
    appendChild(option) { this.children.push(option); }, value: '' };
  const direction = { children: [], set innerHTML(value) { this.children = []; },
    appendChild(option) { this.children.push(option); }, value: '' };
  const elements = { 'water-rwy-icao': selected, 'water-rwy-existing': existing, 'water-rwy-direction': direction };
  const context = vm.createContext({
    window: { appData: { airports: [
      { icao: 'W-EXAMPLE', runwayIdent: '09', surface: 'WATER' },
      { icao: 'W-EXAMPLE', runwayIdent: '18L', surface: 'WATER' },
      { icao: 'W-EXAMPLE', runwayIdent: '36', surface: 'WATER' }
    ] } },
    waterRunwaySurveyState: {},
    document: { getElementById: id => elements[id], createElement: () => ({}) }
  });
  const names = ['_waterRwyPairFromIdent_', '_waterRwyDirectionOptionsFromPair_', '_waterRwyHeadingFromDirection_',
    '_waterRwySurfaceText_', '_waterRwyIsWaterRow_', '_waterRwyRowsForIcao_',
    'waterRwyApplyDirectionOptions', 'waterRwyRefreshRunwayOptions'];
  vm.runInContext(names.map(name => extract(name)).join('\n'), context);
  context.waterRwyRefreshRunwayOptions();
  assert.deepEqual(existing.children.slice(1).map(item => item.value), ['09', '18L', '36']);
  context.waterRwyApplyDirectionOptions('18L');
  assert.deepEqual(direction.children.map(item => item.value), ['18L']);
  assert.equal(context._waterRwyPairFromIdent_('RWY 09L/27R'), '09L/27R');
  assert.equal(context._waterRwyPairFromIdent_('09'), '09');
  assert.equal(context._waterRwyPairFromIdent_('37'), '');
});

test('hosted and offline water survey normalization stay aligned', { skip: !process.env.FLIGHT_APP_BACKEND }, () => {
  const source = fs.readFileSync(path.join(process.env.FLIGHT_APP_BACKEND, 'PilotApp.html'), 'utf8');
  assert.equal(extract('_waterRwyPairFromIdent_').replace(/\r\n/g, '\n'),
    extract('_waterRwyPairFromIdent_', source).replace(/\r\n/g, '\n'));
});
