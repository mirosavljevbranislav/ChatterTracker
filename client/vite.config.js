import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../public',
    emptyOutDir: true,
    // fixed file names so rebuilds overwrite instead of piling up hashed copies
    rollupOptions: { output: { entryFileNames: 'assets/app.js', assetFileNames: 'assets/app[extname]' } },
  },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3000' } },
});
