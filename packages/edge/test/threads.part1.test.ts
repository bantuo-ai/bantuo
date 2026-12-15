import { setShard } from './shard.ts';
setShard(1, 5);
await import('./threads.suite.ts');
