/**
 * The design system's motion rules for stylelint (design 6.3, 12.7): transitions and animations
 * may only touch transform, opacity, color, background-color and border-color, and never `all`.
 * A transition with no property named transitions `all`, so it is refused too.
 */
import stylelint from 'stylelint';

const {
  createPlugin,
  utils: { report, ruleMessages },
} = stylelint;

export const ANIMATABLE = ['transform', 'opacity', 'color', 'background-color', 'border-color'];
const ruleName = 'sp/animated-properties';

const messages = ruleMessages(ruleName, {
  all: () => 'Never transition "all": name transform, opacity or a colour (design 6.3)',
  property: (property, where) =>
    `"${property}" may not be ${where}: only ${ANIMATABLE.join(', ')} (design 6.3)`,
});

/** Splits a value at commas outside parentheses. */
function topLevel(value, separator) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth === 0 && (separator === ',' ? char === ',' : /\s/.test(char))) {
      if (current.trim() !== '') parts.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

const TIMING = /^(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)$/i;
const isTime = (token) => /^[+-]?(\d*\.)?\d+m?s$/i.test(token);
const isFunction = (token) => /^[a-z-]+\(/i.test(token);
const isBehavior = (token) => /^(normal|allow-discrete)$/i.test(token);

/** The property a single transition names, or `all` when it names none. */
function transitionProperty(item) {
  const named = topLevel(item, ' ').find(
    (token) => !isTime(token) && !TIMING.test(token) && !isFunction(token) && !isBehavior(token),
  );
  return (named ?? 'all').toLowerCase();
}

const rule = (enabled) => (root, result) => {
  if (!enabled) return;
  const check = (node, property, where) => {
    if (property === 'none') return;
    if (property === 'all') {
      report({ ruleName, result, node, message: messages.all(), word: 'all' });
    } else if (!ANIMATABLE.includes(property)) {
      report({
        ruleName,
        result,
        node,
        message: messages.property(property, where),
        word: property,
      });
    }
  };
  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    if (prop === 'transition') {
      for (const item of topLevel(decl.value, ','))
        check(decl, transitionProperty(item), 'transitioned');
    } else if (prop === 'transition-property') {
      for (const item of topLevel(decl.value, ',')) check(decl, item.toLowerCase(), 'transitioned');
    }
  });
  root.walkAtRules(/^(-webkit-)?keyframes$/i, (atRule) => {
    atRule.walkDecls((decl) => {
      const prop = decl.prop.toLowerCase();
      if (prop === 'animation-timing-function') return;
      check(decl, prop, 'animated');
    });
  });
};
rule.ruleName = ruleName;
rule.messages = messages;

/**
 * Travel and scale in keyframes go through the motion tokens (design 6.1): a raw px distance or a
 * scale other than 1 would not stop under reduced motion. Percentages (a sweep across its own
 * width) are not travel distances and are allowed.
 */
const tokenRuleName = 'sp/motion-tokens';
const tokenMessages = ruleMessages(tokenRuleName, {
  raw: (value) =>
    `Keyframe transform "${value}" uses a raw distance or scale: use --sp-move-* or the *-scale tokens (design 6.1)`,
});

function rawMotion(value) {
  const withoutVars = value.replace(/var\([^)]*\)/g, '');
  if (/-?\d*\.?\d+px/.test(withoutVars)) return true;
  for (const match of withoutVars.matchAll(/scale[XYZ3d]*\(([^)]*)\)/gi)) {
    const numbers = (match[1] ?? '')
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n !== '');
    if (numbers.some((n) => Number(n) !== 1)) return true;
  }
  return false;
}

const tokenRule = (enabled) => (root, result) => {
  if (!enabled) return;
  root.walkAtRules(/^(-webkit-)?keyframes$/i, (atRule) => {
    atRule.walkDecls(/^transform$/i, (decl) => {
      if (rawMotion(decl.value)) {
        report({
          ruleName: tokenRuleName,
          result,
          node: decl,
          message: tokenMessages.raw(decl.value),
        });
      }
    });
  });
};
tokenRule.ruleName = tokenRuleName;
tokenRule.messages = tokenMessages;

export default [createPlugin(ruleName, rule), createPlugin(tokenRuleName, tokenRule)];
