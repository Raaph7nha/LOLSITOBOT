export type OpggValue = string | number | boolean | null | OpggValue[] | { [key: string]: OpggValue };
export type OpggRecord = Record<string, OpggValue>;

export class OpggFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpggFormatError';
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/;

function camelizeKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

export function camelizeKeys(value: OpggValue): OpggValue {
  if (Array.isArray(value)) return value.map((entrada) => camelizeKeys(entrada));
  if (value !== null && typeof value === 'object') {
    const resultado: OpggRecord = {};
    for (const [key, entrada] of Object.entries(value)) {
      resultado[camelizeKey(key)] = camelizeKeys(entrada);
    }
    return resultado;
  }
  return value;
}

function isRecord(value: OpggValue): value is OpggRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class Parser {
  private position = 0;

  constructor(
    private readonly text: string,
    private readonly classes: Map<string, string[]>,
  ) {}

  parseValue(): OpggValue {
    this.skipWhitespace();
    const char = this.peek();
    if (char === '"') return this.parseString();
    if (char === '[') return this.parseList();
    if (char === '-' || (char >= '0' && char <= '9')) return this.parseNumber();
    if (char === '{') return this.parseJsonObject();

    const identifier = this.parseIdentifier();
    if (identifier === 'true') return true;
    if (identifier === 'false') return false;
    if (identifier === 'None' || identifier === 'none' || identifier === 'null') return null;

    this.skipWhitespace();
    if (this.peek() === '(') return this.parseClass(identifier);
    return identifier;
  }

  expectEnd(): void {
    this.skipWhitespace();
    if (this.position !== this.text.length) {
      throw new OpggFormatError(`Texto inesperado en la posición ${this.position}.`);
    }
  }

  private parseClass(name: string): OpggValue {
    this.expect('(');
    const args: OpggValue[] = [];
    this.skipWhitespace();
    while (this.peek() !== ')') {
      args.push(this.parseValue());
      this.skipWhitespace();
      if (this.peek() === ',') {
        this.position += 1;
        this.skipWhitespace();
        continue;
      }
      break;
    }
    this.expect(')');

    const fields = this.classes.get(name);
    if (!fields) throw new OpggFormatError(`No se encontró la definición de la clase ${name}.`);
    if (fields.length !== args.length) {
      throw new OpggFormatError(
        `La clase ${name} declara ${fields.length} campos pero recibió ${args.length} valores.`,
      );
    }

    const resultado: OpggRecord = {};
    fields.forEach((field, index) => {
      resultado[field] = args[index] ?? null;
    });
    return resultado;
  }

  private parseList(): OpggValue[] {
    this.expect('[');
    const values: OpggValue[] = [];
    this.skipWhitespace();
    while (this.peek() !== ']') {
      values.push(this.parseValue());
      this.skipWhitespace();
      if (this.peek() === ',') {
        this.position += 1;
        this.skipWhitespace();
        continue;
      }
      break;
    }
    this.expect(']');
    return values;
  }

  private parseJsonObject(): OpggValue {
    const start = this.position;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < this.text.length; index += 1) {
      const char = this.text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          const raw = this.text.slice(start, index + 1);
          this.position = index + 1;
          try {
            return JSON.parse(raw) as OpggValue;
          } catch (error) {
            throw new OpggFormatError(`Objeto JSON inválido: ${String(error)}`);
          }
        }
      }
    }
    throw new OpggFormatError('Objeto JSON sin cerrar.');
  }

  private parseString(): string {
    const start = this.position;
    this.position += 1;
    while (this.position < this.text.length) {
      const char = this.text[this.position];
      if (char === '\\') {
        this.position += 2;
        continue;
      }
      if (char === '"') {
        this.position += 1;
        try {
          return JSON.parse(this.text.slice(start, this.position)) as string;
        } catch (error) {
          throw new OpggFormatError(`Cadena inválida: ${String(error)}`);
        }
      }
      this.position += 1;
    }
    throw new OpggFormatError('Cadena sin cerrar.');
  }

  private parseNumber(): number {
    const match = NUMBER.exec(this.text.slice(this.position));
    if (!match) throw new OpggFormatError(`Número inválido en la posición ${this.position}.`);
    this.position += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new OpggFormatError(`Número no finito: ${match[0]}`);
    return value;
  }

  private parseIdentifier(): string {
    const match = IDENTIFIER.exec(this.text.slice(this.position));
    if (!match) {
      throw new OpggFormatError(`Identificador inesperado en la posición ${this.position}.`);
    }
    this.position += match[0].length;
    return match[0];
  }

  private peek(): string {
    return this.text[this.position] ?? '';
  }

  private expect(char: string): void {
    if (this.peek() !== char) {
      throw new OpggFormatError(`Se esperaba «${char}» en la posición ${this.position}.`);
    }
    this.position += 1;
  }

  private skipWhitespace(): void {
    while (this.position < this.text.length && /\s/.test(this.text[this.position] ?? '')) {
      this.position += 1;
    }
  }
}

/**
 * OP.GG MCP devuelve una representación compacta con forma de clases, por ejemplo:
 *   class Champion: champion_id,key,name
 *   Champion(1,"Annie","Annie")
 * Este parser la convierte en objetos JS con claves camelCase. Si el servidor algún día
 * responde JSON puro, también se acepta.
 */
export function parseOpggToolOutput(text: string): OpggRecord {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new OpggFormatError('La respuesta de OP.GG está vacía.');

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const camelized = camelizeKeys(parsed as OpggValue);
      if (!isRecord(camelized)) throw new OpggFormatError('La respuesta JSON no es un objeto.');
      return camelized;
    } catch (error) {
      if (error instanceof OpggFormatError) throw error;
      throw new OpggFormatError(`JSON inválido: ${String(error)}`);
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const classes = new Map<string, string[]>();
  let index = 0;

  for (; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim();
    if (line.length === 0) break;
    const match = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!match) break;
    const name = match[1] ?? '';
    const fields = (match[2] ?? '')
      .split(',')
      .map((field) => field.trim())
      .filter((field) => field.length > 0);
    classes.set(name, fields);
  }

  while (index < lines.length && (lines[index] ?? '').trim().length === 0) index += 1;
  const expression = lines.slice(index).join('\n').trim();
  if (expression.length === 0) throw new OpggFormatError('La respuesta no contiene datos.');

  const parser = new Parser(expression, classes);
  const value = parser.parseValue();
  parser.expectEnd();

  const camelized = camelizeKeys(value);
  if (!isRecord(camelized)) throw new OpggFormatError('La raíz de la respuesta no es un objeto.');
  return camelized;
}
