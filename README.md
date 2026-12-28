# Real-Time Traffic Monitoring and Route Optimization System (Hyderabad)

## Run locally (Node 18+)
1. Terminal 1: `cd backend` then `npm start`
2. Terminal 2: `npx serve frontend -l 5000`, then open http://localhost:5000

## Deploy
1. Push this folder to a GitHub repository.
2. Render: New > Web Service > pick the repo. Root Directory `backend`, Build Command `npm install`, Start Command `npm start`.
3. Copy the Render URL into `frontend/config.js`, commit and push.
4. Vercel: Add New > Project > pick the repo. Root Directory `frontend`, Framework Preset "Other". Deploy.

## Concepts
- Graph: adjacency list, 16 junctions and 28 roads (`backend/graph.js`).
- Heap / priority queue: a binary min-heap drives Dijkstra and A*, ranks alternate routes, and (negated keys) ranks congested roads.
- Complexity: Dijkstra O((V+E) log V). A* has the same worst case and usually visits fewer nodes.

## Honest limits
Traffic is simulated, roads are straight lines with estimated length (straight line x 1.25),
stops are visited in the order chosen, and fuel is an estimate from typical mileage.
