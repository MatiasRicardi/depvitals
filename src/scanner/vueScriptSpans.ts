/** A half-open range in the original SFC string, measured in UTF-16 code units. */
export type VueScriptSpan = {
  readonly kind: 'normal' | 'setup';
  readonly language: 'js' | 'ts' | 'jsx' | 'tsx';
  readonly start: number;
  readonly end: number;
};

export class VueScriptError extends Error {
  readonly code = 'invalid-source';
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(message);
    this.name = 'VueScriptError';
    this.offset = offset;
  }
}

export type VueTemplateAttribute = {
  name: string;
  offset: number;
  value: string | true;
  valueStart: number;
};

// Optional hooks on the same bounded walk used to locate script bodies.
// Offsets refer to the unmodified SFC, including quotes and line endings.
export type VueTemplateVisitor = {
  unresolvedScript?(): void;
  open(name: string, offset: number, attributes: readonly VueTemplateAttribute[]): void;
  close(): void;
  expression(start: number, end: number): void;
};

type Tag = {
  readonly name: string;
  readonly offset: number;
  readonly end: number;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly attributes: ReadonlyMap<string, string | true>;
  readonly srcQuote: number | undefined;
  readonly repeatedScriptAttribute: boolean;
  readonly hasSupportedLanguage: boolean;
};

type ScriptBlock = {
  readonly kind: VueScriptSpan['kind'];
  readonly language: string | true | undefined;
  readonly external: boolean;
  readonly offset: number;
  readonly start: number;
  readonly end: number;
};

const voidElements = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const rawTemplateElements = new Set(['script', 'style']);
const rcdataTemplateElements = new Set(['textarea', 'title']);
const scriptAttributes = new Set(['lang', 'setup', 'src']);
const space = /[\t\n\f\r ]/u;
const letter = /[a-z]/iu;
const tagNameEnd = /[\t\n\f\r />]/u;
const attributeNameEnd = /[\t\n\f\r />=]/u;

function skipSpace(source: string, cursor: number): number {
  while (space.test(source[cursor] ?? '')) cursor++;
  return cursor;
}

function skipDynamicArgument(source: string, offset: number): number {
  for (let cursor = offset + 1; cursor < source.length; cursor++) {
    const char = source[cursor] ?? '';
    if (char === ']') return cursor + 1;
    if (space.test(char) || source.startsWith('</', cursor)) break;
  }
  throw new VueScriptError('Unterminated Vue dynamic directive argument', offset);
}

function decodeAttributeToken(value: string): string {
  // Only letters, "/" and "+" can affect the supported lang and encoding tokens.
  // Decode their references in the attribute value while preserving source offsets.
  return value.replace(
    /&(?:#(?:[xX]([\da-fA-F]+)|(\d+));?|sol;|plus;)/gu,
    (reference: string, hex: string | undefined, decimal: string | undefined) => {
      if (reference === '&sol;') return '/';
      if (reference === '&plus;') return '+';
      const code = Number.parseInt(hex ?? decimal ?? '', hex === undefined ? 10 : 16);
      return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 47 || code === 43
        ? String.fromCharCode(code)
        : reference;
    },
  );
}

function readTag(
  source: string,
  offset: number,
  jsx = false,
  templateAttributes?: VueTemplateAttribute[],
): Tag | undefined {
  const closing = source[offset + 1] === '/';
  const nameStart = offset + (closing ? 2 : 1);
  if (!letter.test(source[nameStart] ?? '')) return undefined;
  let cursor = nameStart;
  while (cursor < source.length && !tagNameEnd.test(source[cursor] ?? '')) {
    if (source[cursor] === '<') throw new VueScriptError('Malformed Vue tag', cursor);
    cursor++;
  }
  const name = source.slice(nameStart, cursor);
  const attributes = new Map<string, string | true>();
  let srcQuote: number | undefined;
  let repeatedScriptAttribute = false;
  let hasSupportedLanguage = false;
  const dynamicDirective = /(?:[:@#.]|v-[\w-]+:)\[/uy;

  while (cursor < source.length) {
    cursor = skipSpace(source, cursor);
    const selfClosing = source.startsWith('/>', cursor);
    if (source[cursor] === '>' || selfClosing) {
      return {
        name,
        offset,
        end: cursor + (selfClosing ? 2 : 1),
        closing,
        selfClosing,
        attributes,
        srcQuote,
        repeatedScriptAttribute,
        hasSupportedLanguage,
      };
    }
    const start = cursor;
    dynamicDirective.lastIndex = start;
    if (dynamicDirective.test(source)) {
      cursor = skipDynamicArgument(source, dynamicDirective.lastIndex - 1);
    }
    while (cursor < source.length && !attributeNameEnd.test(source[cursor] ?? '')) {
      if (source[cursor] === '<') throw new VueScriptError('Malformed Vue attribute', cursor);
      cursor++;
    }
    if (cursor === start) break;
    const attribute = source.slice(start, cursor);
    cursor = skipSpace(source, cursor);
    let value: string | true = true;
    let valueStart = cursor;
    if (source[cursor] === '=') {
      cursor = skipSpace(source, cursor + 1);
      valueStart = cursor;
      const quote = source[cursor];
      if (quote === '"' || quote === "'") {
        valueStart++;
        if (attribute === 'src') srcQuote = cursor;
        const end = source.indexOf(quote, cursor + 1);
        if (end === -1) break;
        value = source.slice(cursor + 1, end);
        cursor = end + 1;
      } else {
        while (
          cursor < source.length &&
          source[cursor] !== '>' &&
          !space.test(source[cursor] ?? '')
        ) {
          if (source[cursor] === '<') throw new VueScriptError('Malformed Vue attribute', cursor);
          cursor++;
        }
        value = source.slice(valueStart, cursor);
      }
    }
    templateAttributes?.push({ name: attribute, offset: start, value, valueStart });
    if (attribute === 'lang' && typeof value === 'string') {
      value = decodeAttributeToken(value);
      if (value === 'js' || value === 'ts' || (jsx && (value === 'jsx' || value === 'tsx')))
        hasSupportedLanguage = true;
    }
    if (scriptAttributes.has(attribute) && attributes.has(attribute))
      repeatedScriptAttribute = true;
    attributes.set(attribute, value);
  }
  throw new VueScriptError('Unterminated Vue tag', offset);
}

function skipDoctype(source: string, offset: number): number {
  let quote: '"' | "'" | undefined;
  for (let cursor = offset + 9; cursor < source.length; cursor++) {
    const char = source[cursor];
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return cursor + 1;
    }
  }
  throw new VueScriptError('Unterminated Vue DOCTYPE', offset);
}

function skipMarkup(source: string, offset: number): number | undefined {
  let body: number;
  let closing: string;
  if (source.startsWith('<!--', offset)) {
    body = offset + 4;
    closing = '-->';
  } else if (source.startsWith('<![CDATA[', offset)) {
    body = offset + 9;
    closing = ']]>';
  } else if (
    source.slice(offset, offset + 9).toLowerCase() === '<!doctype' &&
    (source[offset + 9] === '>' || space.test(source[offset + 9] ?? ''))
  ) {
    return skipDoctype(source, offset);
  } else if (source.startsWith('<!', offset) || source.startsWith('<?', offset)) {
    body = offset + 2;
    closing = '>';
  } else {
    return undefined;
  }
  const end = source.indexOf(closing, body);
  if (end === -1) throw new VueScriptError('Unterminated Vue markup', offset);
  return end + closing.length;
}

function skipInterpolation(source: string, offset: number): number {
  const end = source.indexOf('}}', offset + 2);
  if (end === -1) throw new VueScriptError('Unterminated Vue interpolation', offset);
  return end + 2;
}

function rawClose(
  source: string,
  open: Tag,
  interpolations = false,
  visitor?: VueTemplateVisitor,
): Tag {
  const name = open.name.toLowerCase();
  const candidates = interpolations ? /<\/|\{\{/gu : /<\//gu;
  candidates.lastIndex = open.end;

  // These blocks cannot nest. Only a matching end tag (or an interpolation in RCDATA)
  // changes how the body is consumed.
  for (let match = candidates.exec(source); match !== null; match = candidates.exec(source)) {
    const { index } = match;
    if (match[0] === '{{') {
      candidates.lastIndex = skipInterpolation(source, index);
      visitor?.expression(index + 2, candidates.lastIndex - 2);
      continue;
    }
    const nameStart = index + 2;
    const afterName = nameStart + name.length;
    const boundary = source[afterName] ?? '';
    if (boundary !== '>' && !space.test(boundary)) continue;
    // Stop comparing at the first mismatch. Very long custom names need no substring allocation
    // at every closing-tag lookalike in their bodies.
    let cursor = nameStart;
    while (cursor < afterName && source[cursor]?.toLowerCase() === name[cursor - nameStart]) {
      cursor++;
    }
    if (cursor === afterName) {
      const tag = readTag(source, index);
      if (tag !== undefined) return tag;
    }
  }
  throw new VueScriptError(`Unterminated Vue <${open.name}> block`, open.offset);
}

type Namespace = 'html' | 'svg' | 'math';

type TemplateFrame = {
  readonly name: string;
  readonly spelling: string;
  readonly namespace: Namespace;
  readonly htmlAnnotation: boolean;
  readonly sameNameParent: TemplateFrame | undefined;
  readonly inVPre: boolean;
};

function templateNamespace(parent: TemplateFrame, name: string): Namespace {
  let namespace = parent.namespace;
  if (namespace === 'svg') {
    if (
      parent.spelling === 'foreignObject' ||
      parent.spelling === 'desc' ||
      parent.spelling === 'title'
    ) {
      namespace = 'html';
    }
  } else if (namespace === 'math') {
    if (parent.spelling === 'annotation-xml' && name === 'svg') return 'svg';
    if (
      parent.htmlAnnotation ||
      (/^m(?:[ions]|text)$/u.test(parent.spelling) && name !== 'mglyph' && name !== 'malignmark')
    ) {
      namespace = 'html';
    }
  }
  return namespace === 'html' && (name === 'svg' || name === 'math') ? name : namespace;
}

function skipTemplate(source: string, open: Tag, visitor?: VueTemplateVisitor): number {
  const root: TemplateFrame = {
    name: 'template',
    spelling: 'template',
    namespace: 'html',
    htmlAnnotation: false,
    sameNameParent: undefined,
    inVPre: open.attributes.has('v-pre'),
  };
  const stack = [root];
  const active = new Map([['template', root]]);
  let inXml = false;

  for (let cursor = open.end; cursor < source.length;) {
    const parent = stack.at(-1) ?? root;
    if (!parent.inVPre && source.startsWith('{{', cursor)) {
      const start = cursor + 2;
      cursor = skipInterpolation(source, cursor);
      visitor?.expression(start, cursor - 2);
      continue;
    }
    if (source[cursor] !== '<') {
      cursor++;
      continue;
    }
    const markupEnd = skipMarkup(source, cursor);
    if (markupEnd !== undefined) {
      cursor = markupEnd;
      continue;
    }
    const attributes: VueTemplateAttribute[] | undefined =
      visitor && !parent.inVPre ? [] : undefined;
    const tag = readTag(source, cursor, false, attributes);
    if (tag === undefined) {
      cursor++;
      continue;
    }
    cursor = tag.end;
    const name = tag.name.toLowerCase();
    if (tag.closing) {
      const match = active.get(name);
      if (match === root) {
        if (visitor)
          for (const frame of stack) if (frame !== root && !frame.inVPre) visitor.close();
        return cursor;
      }
      if (match === undefined) continue;
      // A bounded template stays opaque even if some descendants have omitted end tags.
      let frame: TemplateFrame | undefined;
      while ((frame = stack.pop()) !== undefined) {
        if (!frame.inVPre) visitor?.close();
        if (frame.sameNameParent === undefined) active.delete(frame.name);
        else active.set(frame.name, frame.sameNameParent);
        if (stack.at(-1)?.namespace === 'html') inXml = false;
        if (frame === match) break;
      }
      continue;
    }
    const inVPre = parent.inVPre || tag.attributes.has('v-pre');
    if (!inVPre && attributes) visitor?.open(tag.name, tag.offset + 1, attributes);
    if (tag.selfClosing || voidElements.has(tag.name)) {
      if (!inVPre) visitor?.close();
      if (parent.namespace === 'html') inXml = false;
    } else {
      // Vue dispatches special HTML tokens from a lowercase two-character prefix.
      const htmlSpecial = !inXml && tag.name.slice(0, 2) === name.slice(0, 2);
      const rcdata = htmlSpecial && rcdataTemplateElements.has(name);
      const namespace = templateNamespace(parent, tag.name);
      if (rcdata || (htmlSpecial && rawTemplateElements.has(name))) {
        cursor = rawClose(source, tag, rcdata && !inVPre, visitor).end;
        if (!inVPre) visitor?.close();
      } else {
        const encoding = tag.attributes.get('encoding');
        const decodedEncoding =
          tag.name === 'annotation-xml' && typeof encoding === 'string'
            ? decodeAttributeToken(encoding)
            : undefined;
        const frame: TemplateFrame = {
          name,
          spelling: tag.name,
          namespace,
          htmlAnnotation:
            decodedEncoding === 'text/html' || decodedEncoding === 'application/xhtml+xml',
          sameNameParent: active.get(name),
          inVPre,
        };
        stack.push(frame);
        active.set(name, frame);
      }
      if (namespace !== 'html') inXml = true;
    }
  }
  throw new VueScriptError('Unterminated Vue <template> block', open.offset);
}

function isSupported(language: ScriptBlock['language'], jsx: boolean): boolean {
  return (
    language === undefined ||
    language === 'js' ||
    language === 'ts' ||
    (jsx && (language === 'jsx' || language === 'tsx'))
  );
}

function scriptSpans(blocks: readonly ScriptBlock[], jsx: boolean): readonly VueScriptSpan[] {
  const eligible = blocks.filter((block) => isSupported(block.language, jsx));
  for (const block of eligible) {
    for (const other of blocks) {
      if (other === block) continue;
      if (other.kind === block.kind) {
        throw new VueScriptError(
          'Duplicate Vue script block',
          Math.max(block.offset, other.offset),
        );
      }
      if (block.external || other.external || block.language !== other.language) {
        throw new VueScriptError(
          'Incompatible Vue script pair',
          Math.max(block.offset, other.offset),
        );
      }
    }
  }
  return eligible
    .filter((block) => !block.external)
    .map(({ kind, language, start, end }) => ({
      kind,
      language: language === 'tsx' || language === 'jsx' || language === 'ts' ? language : 'js',
      start,
      end,
    }));
}

/** Locate supported inline scripts. Script bodies and inert regions are never interpreted here. */
export function collectVueScriptSpans(
  source: string,
  onStyle?: (language: string, index: number) => void,
  jsx = false,
  onExternal?: (specifier: string, quote: number) => void,
  template?: VueTemplateVisitor,
): readonly VueScriptSpan[] {
  let request: { specifier: string; quote: number } | undefined;
  const blocks: ScriptBlock[] = [];
  let hasTemplate = false;
  let styleIndex = 0;
  const boundaries = /<|\{\{/gu;
  for (let match = boundaries.exec(source); match !== null; match = boundaries.exec(source)) {
    const cursor = match.index;
    if (match[0] === '{{') {
      boundaries.lastIndex = skipInterpolation(source, cursor);
      continue;
    }
    const markupEnd = skipMarkup(source, cursor);
    if (markupEnd !== undefined) {
      boundaries.lastIndex = markupEnd;
      continue;
    }
    const tag = readTag(source, cursor, jsx);
    if (tag === undefined) continue;
    if (tag.closing) throw new VueScriptError('Unexpected Vue closing tag', tag.offset);
    boundaries.lastIndex = tag.end;
    if (tag.name === 'template') {
      if (hasTemplate) throw new VueScriptError('Duplicate Vue template block', tag.offset);
      hasTemplate = true;
      if (tag.selfClosing) continue;

      const lang = tag.attributes.get('lang');
      boundaries.lastIndex =
        lang === undefined || lang === true || lang === '' || lang === 'html'
          ? skipTemplate(source, tag, tag.attributes.has('src') ? undefined : template)
          : rawClose(source, tag).end;
      continue;
    }
    const close = tag.selfClosing ? undefined : rawClose(source, tag);
    if (close !== undefined) boundaries.lastIndex = close.end;
    if (tag.name === 'style') {
      const lang = tag.attributes.get('lang');
      if (
        typeof lang === 'string' &&
        (tag.attributes.has('src') || (close && source.slice(tag.end, close.offset).trim()))
      )
        onStyle?.(lang, styleIndex);
      styleIndex++;
    }
    if (tag.name !== 'script') continue;
    const end = close?.offset ?? tag.end;
    const kind = tag.attributes.has('setup') ? 'setup' : 'normal';
    const language = tag.attributes.get('lang');
    const external = tag.attributes.has('src');
    if (!external && source.slice(tag.end, end).trim() === '') continue;
    if (tag.repeatedScriptAttribute && (isSupported(language, jsx) || tag.hasSupportedLanguage)) {
      throw new VueScriptError('Ambiguous Vue script attribute', tag.offset);
    }
    if (kind === 'setup' && external && isSupported(language, jsx)) {
      throw new VueScriptError('Vue script setup cannot use src', tag.offset);
    }
    if (external && isSupported(language, jsx)) {
      if (source.slice(tag.end, end).trim())
        throw new VueScriptError('Vue script src cannot have inline content', tag.offset);
      const specifier = tag.attributes.get('src');
      if (typeof specifier === 'string' && tag.srcQuote !== undefined)
        request = { specifier, quote: tag.srcQuote };
    }
    blocks.push({ kind, language, external, offset: tag.offset, start: tag.end, end });
  }
  const spans = scriptSpans(blocks, jsx);
  if (spans.length !== blocks.length) template?.unresolvedScript?.();
  if (request) onExternal?.(request.specifier, request.quote);
  return spans;
}
