/** Decides which search engine a query goes to. Pure, so it can be tested without a browser. */
export interface SearchRoute {
  name: string;
  prefix?: string;
  pattern?: string;
  transform: 'none' | 'upper' | 'lower';
  url_template: string;
}

export interface Resolved {
  url: string;
  /** Name of the matching route, or '' for the default engine. */
  name: string;
}

const compiled = new Map<string, RegExp | null>();
function compile(pattern: string): RegExp | null {
  if (!compiled.has(pattern)) {
    try {
      compiled.set(pattern, new RegExp(pattern, 'i'));
    } catch {
      compiled.set(pattern, null);
    }
  }
  return compiled.get(pattern)!;
}

const fill = (template: string, text: string, transform: SearchRoute['transform']) => {
  const value = transform === 'upper' ? text.toUpperCase() : transform === 'lower' ? text.toLowerCase() : text;
  return template.replaceAll('%s', encodeURIComponent(value));
};

/** The first matching route wins, in the order they are listed. */
export function resolveSearch(query: string, defaultTemplate: string, routes: SearchRoute[]): Resolved {
  const text = query.trim();
  const [first = '', ...rest] = text.split(/\s+/);
  const remainder = rest.join(' ');

  for (const route of routes) {
    const label = route.name || route.prefix || route.pattern || '';
    if (route.prefix !== undefined && remainder && first.toLowerCase() === route.prefix.toLowerCase()) {
      return { url: fill(route.url_template, remainder, route.transform), name: label };
    }
    if (route.pattern !== undefined && text && compile(route.pattern)?.test(text)) {
      return { url: fill(route.url_template, text, route.transform), name: label };
    }
  }
  return { url: fill(defaultTemplate, text, 'none'), name: '' };
}
