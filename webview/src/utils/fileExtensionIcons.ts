import * as icons from './icons';

/** File extension → icon mapping */
export const EXTENSION_MAP: Record<string, string> = {
  // Programming languages - mainstream
  ts: icons.icon_typescript,
  tsx: icons.icon_typescript,
  cts: icons.icon_typescript,
  mts: icons.icon_typescript,
  js: icons.icon_javascript,
  jsx: icons.icon_javascript,
  cjs: icons.icon_javascript,
  mjs: icons.icon_javascript,
  py: icons.icon_python,
  java: icons.icon_java,
  jar: icons.icon_java,
  war: icons.icon_java,
  go: icons.icon_go,
  rs: icons.icon_rust,
  php: icons.icon_php,
  c: icons.icon_c,
  cpp: icons.icon_cpp,
  cc: icons.icon_cpp,
  cxx: icons.icon_cpp,
  'c++': icons.icon_cpp,
  kt: icons.icon_kotlin,
  kts: icons.icon_kotlin,
  swift: icons.icon_swift,
  rb: icons.icon_ruby,

  // Programming languages - extended
  cs: icons.icon_csharp,
  csproj: icons.icon_csharp,
  sln: icons.icon_csharp,
  scala: icons.icon_scala,
  sc: icons.icon_scala,
  pl: icons.icon_perl,
  pm: icons.icon_perl,
  lua: icons.icon_lua,
  r: icons.icon_r,
  rmd: icons.icon_r,
  dart: icons.icon_dart,
  ex: icons.icon_elixir,
  exs: icons.icon_elixir,
  erl: icons.icon_erlang,
  hrl: icons.icon_erlang,
  hs: icons.icon_haskell,
  lhs: icons.icon_haskell,
  clj: icons.icon_clojure,
  cljs: icons.icon_clojure,
  cljc: icons.icon_clojure,
  fs: icons.icon_fsharp,
  fsi: icons.icon_fsharp,
  fsx: icons.icon_fsharp,
  groovy: icons.icon_groovy,
  gvy: icons.icon_groovy,
  jl: icons.icon_julia,
  ml: icons.icon_ocaml,
  mli: icons.icon_ocaml,
  pas: icons.icon_pascal,
  pp: icons.icon_pascal,
  rkt: icons.icon_racket,
  scm: icons.icon_scheme,
  lisp: icons.icon_lisp,
  lsp: icons.icon_lisp,
  f: icons.icon_fortran,
  f90: icons.icon_fortran,
  f95: icons.icon_fortran,
  cob: icons.icon_cobol,
  cbl: icons.icon_cobol,
  asm: icons.icon_assembly,
  s: icons.icon_assembly,
  d: icons.icon_d,
  nim: icons.icon_nim,
  zig: icons.icon_zig,
  cr: icons.icon_crystal,
  purs: icons.icon_purescript,
  elm: icons.icon_elm,
  re: icons.icon_reason,
  rei: icons.icon_reason,
  odin: icons.icon_odin,
  mojo: icons.icon_mojo,
  gleam: icons.icon_gleam,
  res: icons.icon_rescript,
  resi: icons.icon_rescript,
  bal: icons.icon_ballerina,

  // Markup languages
  html: icons.icon_html,
  htm: icons.icon_html,
  xml: icons.icon_xml,

  // Stylesheets
  css: icons.icon_css,
  scss: icons.icon_sass,
  sass: icons.icon_sass,
  less: icons.icon_less,
  styl: icons.icon_stylus,
  stylus: icons.icon_stylus,
  pcss: icons.icon_postcss,
  postcss: icons.icon_postcss,

  // Frameworks
  vue: icons.icon_vue,
  svelte: icons.icon_svelte,
  astro: icons.icon_astro,

  // Configuration files
  json: icons.icon_json,
  yaml: icons.icon_yaml,
  yml: icons.icon_yaml,
  toml: icons.icon_toml,

  // Documentation
  md: icons.icon_markdown,
  markdown: icons.icon_markdown,
  mdx: icons.icon_mdx,
  tex: icons.icon_tex,
  adoc: icons.icon_asciidoc,
  asciidoc: icons.icon_asciidoc,

  // Template languages
  haml: icons.icon_haml,
  pug: icons.icon_pug,
  jade: icons.icon_pug,
  ejs: icons.icon_ejs,
  hbs: icons.icon_handlebars,
  handlebars: icons.icon_handlebars,
  liquid: icons.icon_liquid,
  njk: icons.icon_nunjucks,
  nunjucks: icons.icon_nunjucks,
  jinja: icons.icon_jinja,
  jinja2: icons.icon_jinja,
  j2: icons.icon_jinja,
  twig: icons.icon_twig,

  // GraphQL
  graphql: icons.icon_graphql,
  gql: icons.icon_graphql,

  // Prisma
  prisma: icons.icon_prisma,

  // Build/config tools
  dockerfile: icons.icon_docker,
  makefile: icons.icon_makefile,
  cmake: icons.icon_cmake,
  bazelrc: icons.icon_bazel,
  gradle: icons.icon_gradle,

  // Shell/scripts
  sh: icons.icon_console,
  bash: icons.icon_console,
  zsh: icons.icon_console,
  fish: icons.icon_console,
  bat: icons.icon_console,
  cmd: icons.icon_console,
  ps1: icons.icon_powershell,
  psm1: icons.icon_powershell,
  psd1: icons.icon_powershell,

  // Database
  sql: icons.icon_database,
  sqlite: icons.icon_database,
  db: icons.icon_database,

  // Images/media
  png: icons.icon_image,
  jpg: icons.icon_image,
  jpeg: icons.icon_image,
  gif: icons.icon_image,
  webp: icons.icon_image,
  ico: icons.icon_image,
  bmp: icons.icon_image,
  svg: icons.icon_svg,
  pdf: icons.icon_pdf,
  mp4: icons.icon_video,
  webm: icons.icon_video,
  mov: icons.icon_video,
  avi: icons.icon_video,
  mkv: icons.icon_video,
  mp3: icons.icon_audio,
  wav: icons.icon_audio,
  ogg: icons.icon_audio,
  flac: icons.icon_audio,
  ttf: icons.icon_font,
  otf: icons.icon_font,
  woff: icons.icon_font,
  woff2: icons.icon_font,
  eot: icons.icon_font,

  // Documents
  doc: icons.icon_word,
  docx: icons.icon_word,
  ppt: icons.icon_powerpoint,
  pptx: icons.icon_powerpoint,

  // Archives/binaries
  zip: icons.icon_zip,
  tar: icons.icon_zip,
  gz: icons.icon_zip,
  rar: icons.icon_zip,
  '7z': icons.icon_zip,
  exe: icons.icon_exe,
  dll: icons.icon_dll,
  so: icons.icon_dll,
  dylib: icons.icon_dll,

  // Security/keys
  pem: icons.icon_key,
  key: icons.icon_key,
  pub: icons.icon_key,
  crt: icons.icon_certificate,
  cer: icons.icon_certificate,
  cert: icons.icon_certificate,

  // Logs
  log: icons.icon_log,

  // Lock files
  lock: icons.icon_lock,

  // Protocols
  proto: icons.icon_proto,
  wasm: icons.icon_webassembly,

  // Additional - configuration files
  coffee: icons.icon_coffee,
  dockerignore: icons.icon_docker,
  editorconfig: icons.icon_editorconfig,
  env: icons.icon_dotjs,
  gitignore: icons.icon_git,
  gitattributes: icons.icon_git,
  npmrc: icons.icon_npm,
  nvmrc: icons.icon_nodejs,
  prettierrc: icons.icon_prettier,
  prettierignore: icons.icon_prettier,
  eslintrc: icons.icon_eslint,
  eslintignore: icons.icon_eslint,
  babelrc: icons.icon_babel,
  browserslistrc: icons.icon_browserlist,

  // Additional - programming languages
  h: icons.icon_h,
  hpp: icons.icon_hpp,
  hxx: icons.icon_hpp,
  m: icons.icon_objective_c,
  mm: icons.icon_objective_cpp,
  v: icons.icon_verilog,
  vh: icons.icon_verilog,
  vhd: icons.icon_verilog,
  vhdl: icons.icon_verilog,
  sol: icons.icon_solidity,
  cairo: icons.icon_cairo,
  nix: icons.icon_nix,
  raku: icons.icon_perl,
  tcl: icons.icon_tcl,
  vim: icons.icon_vim,
  ahk: icons.icon_autohotkey,

  // Additional - data formats
  csv: icons.icon_table,
  tsv: icons.icon_table,
  ini: icons.icon_settings,
  cfg: icons.icon_settings,
  conf: icons.icon_settings,
  properties: icons.icon_settings,
  hjson: icons.icon_hjson,

  // Additional - scientific computing
  ipynb: icons.icon_jupyter,
  nb: icons.icon_mathematica,
  mat: icons.icon_matlab,
  rdata: icons.icon_r,

  // Additional - DevOps
  tf: icons.icon_terraform,
  tfvars: icons.icon_terraform,
  hcl: icons.icon_hcl,
  k8s: icons.icon_kubernetes,

  // Additional - database
  mongodb: icons.icon_database,
  redis: icons.icon_database,

  // Additional - document formats
  rst: icons.icon_readme,
  org: icons.icon_todo,
  txt: icons.icon_document,
  rtf: icons.icon_document,
  epub: icons.icon_epub,

  // Additional - other
  http: icons.icon_http,
  rest: icons.icon_http,
  snap: icons.icon_jest,
  spec: icons.icon_test_ts,
  test: icons.icon_test_ts,
  feature: icons.icon_cucumber,
  stories: icons.icon_storybook,
  story: icons.icon_storybook,
};
