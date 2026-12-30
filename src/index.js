import 'dotenv/config.js';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/neon-http/migrator';
import { db } from '#config/database.js';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

if (process.env.NODE_ENV !== 'production') {
  for (let attempt = 1; attempt <= 60; attempt++) {
    try {
      await migrate(db, { migrationsFolder });
      break;
    } catch (err) {
      if (attempt === 60) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

await import('./server.js');
