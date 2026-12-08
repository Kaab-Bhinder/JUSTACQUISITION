import { useEffect, useRef, useState } from "react";
import { Download, FileSpreadsheet, FileText, Table2 } from "lucide-react";
import { S } from "../theme.js";

/* ----------------------------------------------------------------------
   Export menu

   One button, three formats, off the leads currently on screen — whatever
   the search box and the stage filter have narrowed it to, not the whole
   vertical. CSV and Excel carry the full sheet; PDF is the same rows, laid
   out to be read rather than reopened.
---------------------------------------------------------------------- */
export function ExportMenu({ onCsv, onXlsx, onPdf, disabled }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const pick = (fn) => () => { setOpen(false); fn(); };

  return (
    <div style={S.menuWrap} ref={ref}>
      <button className="btn-ghost" style={{ ...S.btnGhost, padding: "9px 14px" }}
        disabled={disabled} aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(v => !v)}>
        <Download size={14} /> Download
      </button>
      {open && (
        <div style={S.menuPanel} role="menu">
          <button className="menu-item" style={S.menuItem} role="menuitem" onClick={pick(onCsv)}>
            <Table2 size={14} /> CSV
          </button>
          <button className="menu-item" style={S.menuItem} role="menuitem" onClick={pick(onXlsx)}>
            <FileSpreadsheet size={14} /> Excel (.xlsx)
          </button>
          <button className="menu-item" style={S.menuItem} role="menuitem" onClick={pick(onPdf)}>
            <FileText size={14} /> PDF
          </button>
        </div>
      )}
    </div>
  );
}
