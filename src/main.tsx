import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { PlayoutOutputMode, PlayoutOutputView } from './components/PlayoutOutputView';
import './index.css';

const params = new URLSearchParams(window.location.search);
const rawOutput = params.get('output');
const outputMode: PlayoutOutputMode | null =
  rawOutput === 'projector' || rawOutput === 'overlays' || rawOutput === 'clean'
    ? rawOutput
    : null;

createRoot(document.getElementById('root')!).render(
  outputMode ? <PlayoutOutputView mode={outputMode} /> : <App />
);
