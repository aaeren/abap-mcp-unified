import { DynproHandlers } from '../../handlers/DynproHandlers';

/** Fake RunHandlers: records the generated ABAP and answers with a successful write. */
function make() {
  const bodies: string[] = [];
  const run: any = {
    executeAbap: async (body: string) => {
      bodies.push(body);
      return '__DYNPRO_WRITE_RESULT__\n{"subrc":0,"msgid":"","msgno":"000","program":"ZP","dynnr":"0100"}\n';
    }
  };
  return { h: new DynproHandlers({} as any, run), bodies };
}

/** Decode the base64 JSON payload embedded in generated ABAP. */
function payload(body: string): any {
  const m = body.match(/lv_b64 = ([\s\S]*?)\.\n/);
  if (!m) throw new Error('no payload in body');
  const b64 = [...m[1].matchAll(/[`']([A-Za-z0-9+/=]*)[`']/g)].map(x => x[1]).join('');
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
}

const args = (header: any) => ({
  program: 'zp', dynpro_number: '100', header, fields: [],
  flow_logic: ['PROCESS BEFORE OUTPUT.', 'PROCESS AFTER INPUT.']
});

describe('abap_dynpro_create / abap_dynpro_update: no_toolbar', () => {
  it.each([
    [{ no_toolbar: true }, 'X'],
    [{ no_toolbar: 'X' }, 'X'],     // as abap_dynpro_read returns it
    [{ no_toolbar: false }, ''],
    [{ no_toolbar: '' }, ''],
    [{}, ''],
  ])('%j is sent as "%s"', async (header, expected) => {
    for (const tool of ['abap_dynpro_create', 'abap_dynpro_update']) {
      const { h, bodies } = make();
      await h.handle(tool, args(header));
      expect(payload(bodies[0]).header.no_toolbar).toBe(expected);
    }
  });
});
