import { soapFault, xmlEscape, xmlItems, xmlValue } from '../../lib/soapRfc';

// Shapes as returned by /sap/bc/soap/rfc (S/4HANA, SAP_BASIS 757).
const IMPORT_RESPONSE =
  '<?xml version="1.0" encoding="UTF-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">' +
  '<SOAP-ENV:Body><n0:CTS_API_IMPORT_CHANGE_REQUEST.Response xmlns:n0="urn:sap-com:document:sap:rfc:functions">' +
  '<MESSAGE>Request DEVK900123 imported into QAS 100</MESSAGE>' +
  '<REQUESTS><item><REQUEST>DEVK900123</REQUEST><RETCODE>008</RETCODE></item></REQUESTS>' +
  '<RETCODE>009</RETCODE>' +
  '</n0:CTS_API_IMPORT_CHANGE_REQUEST.Response></SOAP-ENV:Body></SOAP-ENV:Envelope>';

const READ_TABLE_RESPONSE =
  '<n0:RFC_READ_TABLE.Response><ET_DATA></ET_DATA><DATA>' +
  '<item><WA>20261202141601|&#60;|0000|   |20261202141601004671</WA></item>' +
  '<item><WA>20261202141605|I|0004|100|20261202141601004671</WA></item>' +
  '</DATA><OPTIONS><item><TEXT>TRKORR = &#39;DEVK900120&#39;</TEXT></item></OPTIONS></n0:RFC_READ_TABLE.Response>';

const FAULT =
  '<SOAP-ENV:Envelope><SOAP-ENV:Body><SOAP-ENV:Fault><faultcode>SOAP-ENV:Client</faultcode>' +
  '<faultstring>TABLE_NOT_AVAILABLE</faultstring><detail><n0:RFC_READ_TABLE.Exception>' +
  '<Name>TABLE_NOT_AVAILABLE</Name><Message><ID>DA</ID><Number>300</Number></Message>' +
  '</n0:RFC_READ_TABLE.Exception></detail></SOAP-ENV:Fault></SOAP-ENV:Body></SOAP-ENV:Envelope>';

describe('soapRfc XML helpers', () => {
  it('reads the top-level RETCODE only after removing the REQUESTS table', () => {
    expect(xmlValue(IMPORT_RESPONSE, 'RETCODE')).toBe('008');          // first match is the item
    const top = IMPORT_RESPONSE.replace(/<REQUESTS>[\s\S]*?<\/REQUESTS>/, '');
    expect(xmlValue(top, 'RETCODE')).toBe('009');
    expect(xmlValue(top, 'MESSAGE')).toBe('Request DEVK900123 imported into QAS 100');
  });

  it('splits table items and decodes numeric entities', () => {
    const items = xmlItems(READ_TABLE_RESPONSE, 'DATA');
    expect(items).toHaveLength(2);
    expect(xmlValue(items[0], 'WA')).toBe('20261202141601|<|0000|   |20261202141601004671');
    expect(xmlValue(xmlItems(READ_TABLE_RESPONSE, 'OPTIONS')[0], 'TEXT')).toBe("TRKORR = 'DEVK900120'");
    expect(xmlItems(READ_TABLE_RESPONSE, 'NOPE')).toEqual([]);
  });

  it('treats an empty element as an empty string and a missing one as undefined', () => {
    expect(xmlValue('<A><RETCODE/></A>', 'RETCODE')).toBe('');
    expect(xmlValue('<A><RETCODE></RETCODE></A>', 'RETCODE')).toBe('');
    expect(xmlValue('<A></A>', 'RETCODE')).toBeUndefined();
  });

  it('turns a SOAP fault into readable text and ignores normal answers', () => {
    expect(soapFault(FAULT)).toBe('TABLE_NOT_AVAILABLE: message DA 300');
    expect(soapFault(IMPORT_RESPONSE)).toBeUndefined();
  });

  it('escapes XML special characters', () => {
    expect(xmlEscape(`TRKORR = 'A' & <B>`)).toBe('TRKORR = \'A\' &amp; &lt;B&gt;');
  });
});
