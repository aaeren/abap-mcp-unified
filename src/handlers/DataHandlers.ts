import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import { formatError } from '../lib/errors.js';

export class DataHandlers extends BaseHandler {
  getTools(): ToolDefinition[] {
    return [
      {
        name: 'abap_query',
        annotations: { readOnlyHint: true },
        description:
          'Execute a SQL query against the SAP database via ADT. ' +
          'Use OpenSQL syntax (FROM clause, WHERE, ORDER BY). ' +
          'For complex data investigations, prefer abap_run which gives full ABAP logic.',
        inputSchema: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: 'The SQL query string (parameter name is "sql", not "query"). OpenSQL syntax, e.g. SELECT * FROM VBRP WHERE VBELN = \'0090001234\' UP TO 10 ROWS' },
            limit: { type: 'number', description: 'Max rows to return (default 100)' }
          },
          required: ['sql']
        }
      },
      {
        name: 'abap_table',
        annotations: { readOnlyHint: true },
        description:
          'Read contents of an ABAP table or CDS view. ' +
          'Supports an optional WHERE clause including LIKE, BETWEEN, and comparisons. ' +
          'For multi-table joins or subqueries, use abap_query instead.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Table or CDS view name, e.g. VBRP or /ABC/C_CPR_SQL_VIEW' },
            where: { type: 'string', description: 'Optional WHERE clause (OpenSQL), e.g. VBELN = \'0090001234\' or STATUS LIKE \'A%\'' },
            limit: { type: 'number', description: 'Max rows to return (default 100)' }
          },
          required: ['name']
        }
      }
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'abap_query': return this.handleQuery(args);
      case 'abap_table': return this.handleTable(args);
      default: throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
    }
  }

  private async handleQuery(args: any): Promise<any> {
    try {
      // The library's runQuery() omits Content-Type, causing a 400 on all systems.
      // Also strip UP TO N ROWS from the SQL — the endpoint uses ?rowNumber instead.
      let sql: string = args.sql || args.query || '';
      let rowNumber: number = args.limit || 100;
      const upToMatch = sql.match(/\bUP\s+TO\s+(\d+)\s+ROWS\b/i);
      if (upToMatch) {
        rowNumber = parseInt(upToMatch[1], 10) || rowNumber;
        sql = sql.replace(/\s*\bUP\s+TO\s+\d+\s+ROWS\b/i, '').trim();
      }

      // Stateless session (see BaseHandler.freestyle) — on the shared stateful session the 19th
      // query of a server's lifetime failed with HTTP 400 and every later one too.
      const result = await this.freestyle(sql, rowNumber);
      return this.success({ result });
    } catch (error: any) {
      this.fail(this.queryError('abap_query', error));
    }
  }

  /** Error text plus the fix for the endpoint's 255-character statement cut. */
  private queryError(op: string, error: any): string {
    const msg = formatError(op, error);
    return /only one select|yaln.zca bir select|longer than 255|255 karakter/i.test(msg)
      ? `${msg} — the data preview endpoint cuts statements longer than ~255 characters and breaks a literal that falls on the cut. ` +
        `Shorten the statement (fewer columns, table aliases) or split a long IN list into several queries.`
      : msg;
  }

  private async handleTable(args: any): Promise<any> {
    try {
      const limit = args.limit || 100;
      const where = args.where || '';
      // Always freestyle on the stateless session: the DDIC preview (tableContents) rejects
      // LIKE/BETWEEN and, like every data preview, generates programs in the session it runs in.
      const sql = where
        ? `SELECT * FROM ${args.name} WHERE ${where}`
        : `SELECT * FROM ${args.name}`;
      const result = await this.freestyle(sql, limit);
      return this.success({ result });
    } catch (error: any) {
      this.fail(this.queryError(`abap_table(${args.name})`, error));
    }
  }
}
