/** CSS Modules, as Next.js and Vite compile them: class names in, scoped names out. */
declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
