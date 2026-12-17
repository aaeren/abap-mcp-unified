import {
  applyEdit, applyEdits, editsFromArgs, eolOf, firstDifference, fmHasParameters, lineCount,
  normalizeSource, sourceHash, toLf, uniqueClassName, withEol,
} from '../../lib/sourceEdit';
import { transactionOf } from '../../lib/webgui';

const CRLF_METHOD = [
  '  METHOD get_data.',
  '    DATA lv_a TYPE i.',
  '    lv_a = 1.',
  '    lv_a = lv_a + 1.',
  '  ENDMETHOD.',
].join('\r\n');

describe('line ends', () => {
  it('detects CRLF and LF', () => {
    expect(eolOf('a\r\nb')).toBe('\r\n');
    expect(eolOf('a\nb')).toBe('\n');
  });

  it('round-trips CRLF source through LF', () => {
    expect(withEol(toLf(CRLF_METHOD), '\r\n')).toBe(CRLF_METHOD);
  });
});

describe('applyEdit', () => {
  const lf = toLf(CRLF_METHOD);

  it('matches a multi-line old_string against CRLF source (the abap_edit_method bug)', () => {
    const r = applyEdit(lf, { old_string: '    lv_a = 1.\n    lv_a = lv_a + 1.', new_string: '    lv_a = 2.' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.tolerant).toBe(false);
      expect(withEol(r.text, '\r\n')).toBe(
        ['  METHOD get_data.', '    DATA lv_a TYPE i.', '    lv_a = 2.', '  ENDMETHOD.'].join('\r\n'));
    }
  });

  it('accepts an old_string that itself has CRLF', () => {
    const r = applyEdit(lf, { old_string: '    lv_a = 1.\r\n    lv_a = lv_a + 1.', new_string: 'x' });
    expect(r.ok).toBe(true);
  });

  it('keeps $& and $\' in the replacement literally', () => {
    const r = applyEdit(lf, { old_string: 'lv_a = 1.', new_string: `lv_s = '$&$\`$'.` });
    expect(r.ok && r.text.includes(`lv_s = '$&$\`$'.`)).toBe(true);
  });

  it('refuses an ambiguous match unless replace_all', () => {
    const r = applyEdit(lf, { old_string: 'lv_a', new_string: 'lv_b' });
    expect(r).toEqual({ ok: false, reason: 'ambiguous', count: 4 });
    const all = applyEdit(lf, { old_string: 'lv_a', new_string: 'lv_b', replace_all: true });
    expect(all.ok && all.replacements).toBe(4);
    expect(all.ok && all.text.includes('lv_a')).toBe(false);
  });

  it('reports not_found and empty', () => {
    expect(applyEdit(lf, { old_string: 'lv_zzz', new_string: '' })).toEqual({ ok: false, reason: 'not_found', count: 0 });
    expect(applyEdit(lf, { old_string: '  \n', new_string: 'x' })).toEqual({ ok: false, reason: 'empty', count: 0 });
  });

  it('retries ignoring indentation and trailing blanks, without doubling indentation', () => {
    const src = '    IF lv_a = 1.   \n      lv_b = 2.\n    ENDIF.';
    const r = applyEdit(src, { old_string: '  IF lv_a = 1.\n  lv_b = 2.', new_string: '  IF lv_a = 3.\n  lv_b = 4.' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.tolerant).toBe(true);
      expect(r.text).toBe('    IF lv_a = 3.\n  lv_b = 4.\n    ENDIF.');
    }
  });

  it('does not treat different tokens as whitespace differences', () => {
    expect(applyEdit('lv_a = 1.', { old_string: 'lv_a=1.', new_string: 'x' }).ok).toBe(false);
  });
});

describe('applyEdits / editsFromArgs', () => {
  it('applies edits in order and reports the failing index', () => {
    const ok = applyEdits('a b c', [{ old_string: 'a', new_string: 'x' }, { old_string: 'x b', new_string: 'y' }]);
    expect(ok).toEqual({ ok: true, text: 'y c', replacements: 2, tolerant: 0 });
    const bad = applyEdits('a b c', [{ old_string: 'a', new_string: 'x' }, { old_string: 'q', new_string: 'y' }]);
    expect(bad).toEqual({ ok: false, index: 1, reason: 'not_found', count: 0 });
  });

  it('builds the edit list from either form', () => {
    expect(editsFromArgs({ old_string: 'a', new_string: 'b' })).toEqual([{ old_string: 'a', new_string: 'b', replace_all: false }]);
    expect(editsFromArgs({ edits: [{ old_string: 'a', new_string: 'b' }] })).toHaveLength(1);
    expect(editsFromArgs({})).toEqual([]);
  });
});

describe('hash / compare', () => {
  it('ignores line ends, trailing blanks and empty lines', () => {
    expect(sourceHash('A.\r\nB.  \r\n\r\n')).toBe(sourceHash('A.\nB.'));
    expect(normalizeSource('A.  \nB.\n\n')).toBe('A.\nB.');
    // SAP inserts empty lines after a function module signature when it stores the source
    expect(sourceHash('FUNCTION z.\n  x = 1.\nENDFUNCTION.')).toBe(sourceHash('FUNCTION z.\n\n\n  x = 1.\n\nENDFUNCTION.'));
    expect(lineCount('A.\r\nB.\r\n')).toBe(2);
    expect(lineCount('')).toBe(0);
  });

  it('changes with the content', () => {
    expect(sourceHash('A.\nB.')).not.toBe(sourceHash('A.\nC.'));
  });

  it('finds the first differing line', () => {
    expect(firstDifference('a\nb\nc', 'a\r\nb\r\nc')).toBeUndefined();
    expect(firstDifference('a\nb\nc', 'a\nX\nc')).toEqual({ line: 2, a: 'b', b: 'X' });
    expect(firstDifference('a\nb', 'a')).toEqual({ line: 2, a: 'b', b: '<end of source>' });
    expect(firstDifference('a\n\nb', 'a\nc')).toEqual({ line: 3, a: 'b', b: 'c' });
    expect(firstDifference('a', 'a\nc')).toEqual({ line: 2, a: '<end of source>', b: 'c' });
  });
});

describe('fmHasParameters', () => {
  it('sees a source-based signature', () => {
    expect(fmHasParameters('FUNCTION z_fm\r\n  IMPORTING\r\n    VALUE(iv_a) TYPE i\r\n  EXPORTING\r\n    ev_b TYPE i.\r\n  ev_b = iv_a.\r\nENDFUNCTION.')).toBe(true);
  });

  it('sees the classic interface comment block', () => {
    expect(fmHasParameters('FUNCTION z_fm.\n*"----\n*"*"Local Interface:\n*"  IMPORTING\n*"     VALUE(IV_A) TYPE  I\n*"----\nENDFUNCTION.')).toBe(true);
  });

  it('is false for a body-only source', () => {
    expect(fmHasParameters('FUNCTION z_fm.\n  " IMPORTING is only a comment here\n  CALL FUNCTION \'X\' EXPORTING a = 1.\nENDFUNCTION.')).toBe(false);
    expect(fmHasParameters('FUNCTION z_fm.\nENDFUNCTION.')).toBe(false);
  });
});

describe('uniqueClassName', () => {
  it('stays within 30 characters and keeps the base', () => {
    const n = uniqueClassName('ZCL_TMP_DYNPRO_DELETE');
    expect(n.length).toBeLessThanOrEqual(30);
    expect(n.startsWith('ZCL_TMP_DYNPRO_DELETE_')).toBe(true);
    expect(uniqueClassName('zcl_a_very_long_base_name_that_overflows').length).toBe(30);
  });

  it('differs between calls', () => {
    const names = new Set(Array.from({ length: 50 }, () => uniqueClassName('ZCL_TMP_ADT_RUN')));
    expect(names.size).toBe(50);
  });
});

describe('transactionOf', () => {
  it('extracts a plain transaction code', () => {
    expect(transactionOf('/nSE38')).toBe('SE38');
    expect(transactionOf('se16n')).toBe('SE16N');
    expect(transactionOf('/n/ABC/TCODE')).toBe('/ABC/TCODE');
  });

  it('rejects commands that are not a plain transaction start', () => {
    expect(transactionOf('/oSE38')).toBeUndefined();
    expect(transactionOf('/nex')).toBeUndefined();
    expect(transactionOf('/nend')).toBeUndefined();
    expect(transactionOf('SE38 extra')).toBeUndefined();
    expect(transactionOf('')).toBeUndefined();
  });
});
