# GreenRoots 🌿

A full-stack reforestation platform featuring geotagged tree tracking, carbon impact calculators, live community activity, and verified donor photo galleries.

---

## 🚀 How to Run Locally

### 1. Prerequisites
- **Node.js**: v18 or higher
- **MongoDB**: Either a local MongoDB instance (`mongodb://127.0.0.1:27017/greenroots`) or a free [MongoDB Atlas](https://www.mongodb.com/cloud/atlas) cluster.

---

### 2. Environment Setup (.env)

Create `server/.env` using `server/.env.example` as a reference:

```env
PORT=5000
MONGO_URI=mongodb://127.0.0.1:27017/greenroots
JWT_SECRET=greenroots_local_secret_key_2026
JWT_EXPIRES_IN=1d
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.5-flash
ADMIN_PASSWORD=change_this_admin_password
```

If the React app is run separately from the backend, create `client/.env`:

```env
REACT_APP_API_URL=http://localhost:5000
```

Real `.env` files contain private credentials and are ignored by Git.

---

### 3. Install Dependencies

From the project root, install all client and server dependencies:

```bash
npm install
```

---

### 4. Build and Run the Complete Application

This command builds the React app and starts the Express server:

```bash
npm run dev
```

Open:

```text
http://localhost:5000
```

The Express server serves the built frontend and the API from the same port.

---

### 5. Run Client and Server Separately

Backend:

```bash
npm run dev --workspace=server
```

The backend runs at `http://localhost:5000`.

Frontend:

```bash
npm start --workspace=client
```

The React development server runs at `http://localhost:3000`.

---

### 6. Optional: Seed the Database

To populate an empty database with initial data:

```bash
node server/seed.js
```

---

### 7. Push the Project to GitHub

From the project root:

```bash
git init
git add .
git commit -m "Add GreenRoots project" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
git branch -M main
git remote add origin https://github.com/thanushreeDN12/GreenRoots.git
git push -u origin main
```

If the existing GitHub repository already contains commits, fetch and merge them before pushing:

```bash
git fetch origin
git merge origin/main --allow-unrelated-histories
git push -u origin main
```


