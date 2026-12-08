import 'dotenv/config';
import { seedDemo20DaysInDatabase } from '../src/services/demoSeedService';

async function main() {
  console.log('Seeding 10 demo users + 20-day simulation directly into PostgreSQL...');
  const result = await seedDemo20DaysInDatabase(1, 20);
  console.log(JSON.stringify(result, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
