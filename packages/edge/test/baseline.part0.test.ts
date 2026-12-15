import { setShard } from './shard.ts';
setShard(0, 15);
await import('./baseline.suite.ts');
