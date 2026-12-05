# BODH API (`bodh-api`)

Standalone Node.js + Express + Prisma + TypeScript backend for the BODH platform, configured for both local development and **Netlify Functions** deployment from Git.

## Local Development
1. Copy `.env.example` to `.env`.
2. `npm install`
3. `npx prisma generate`
4. `npm run dev` (starts on `http://localhost:4000`)
5. `npm test` (runs Vitest suite)

## Deploy to Netlify from Git
1. Initialize Git inside `api/` (`git init`, `git add .`, `git commit -m "Initial api"`), push to GitHub/GitLab/Bitbucket.
   - `.gitignore` excludes `node_modules/`, `dist/`, `.netlify/`, and `.env*`.
2. In Netlify: **Add new site → Import an existing project** and select this `api` repository.
3. Netlify reads `netlify.toml` automatically:
   - Build command: `npx prisma generate && npm run build`
   - Functions directory: `netlify/functions` (`api.ts` wraps Express via `serverless-http`)
   - All routes (`/*`) redirect to `/.netlify/functions/api/:splat`
4. Add environment variables from `.env.example` in **Netlify Site Settings → Environment variables** (especially `CORS_ORIGINS`, `DATABASE_URL`, `REWARD_ENGINE_SIMULATION_MODE`).
5. Use your live Netlify URL (e.g. `https://your-bodh-api.netlify.app/api/v1`) as `NEXT_PUBLIC_API_URL` in `website` and `VITE_API_URL` in `dashboard`.
# veltrons-server
