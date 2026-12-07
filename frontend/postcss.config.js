export default {
  plugins: {
    // Tailwind v4 trae su propio plugin de PostCSS (el paquete `tailwindcss` ya
    // no se puede usar como plugin). autoprefixer se elimino: v4 aplica los
    // prefijos de vendor con Lightning CSS internamente.
    '@tailwindcss/postcss': {},
  },
}
