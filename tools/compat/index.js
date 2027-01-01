// Cheerio 1.x and css-select 5 still expect the domutils 3 adapter API.
// Remove this dev-only bridge once addons-linter supports domutils 4.
export * from 'domutils-fixed';
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from 'domhandler';

export function findOneChild(test, nodes) {
  return nodes.find(test);
}
