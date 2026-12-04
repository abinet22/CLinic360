import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import {loadCurrency} from './lib/currency';

loadCurrency().finally(() => {
  createRoot(document.getElementById('root')!).render(<App />);
});
