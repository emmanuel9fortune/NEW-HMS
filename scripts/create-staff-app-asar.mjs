import { createPackage } from '@electron/asar';
import path from 'node:path';

const source = path.resolve(process.argv[2] ?? 'apps/desktop');
const destination = path.resolve(process.argv[3] ?? 'apps/desktop/release-manual/resources/app.asar');
await createPackage(source, destination);
console.log(`Created ${destination}`);
