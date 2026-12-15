import { setShard } from './shard.ts';
setShard(0, 4);
await import('./drafts.suite.ts');
