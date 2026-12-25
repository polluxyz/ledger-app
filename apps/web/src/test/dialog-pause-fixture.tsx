/** 真實瀏覽器中同時暫停兩層原生視窗。 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Dialog } from '../components/Dialog';
import { DialogPauseContext } from '../components/dialog-pause-context';

export function Fixture() {
  const [paused, setPaused] = useState(false);
  const [parent, setParent] = useState(true);
  const [child, setChild] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setPaused(false)}>
        恢復視窗
      </button>
      <DialogPauseContext.Provider value={paused}>
        <Dialog open={parent} title="父層" onClose={() => setParent(false)}>
          <button type="button" onClick={() => setChild(true)}>
            開啟子層
          </button>
          <Dialog open={child} title="子層" onClose={() => setChild(false)}>
            <input aria-label="子層欄位" />
            <button type="button" onClick={() => setPaused(true)}>
              暫停視窗
            </button>
          </Dialog>
        </Dialog>
      </DialogPauseContext.Provider>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
