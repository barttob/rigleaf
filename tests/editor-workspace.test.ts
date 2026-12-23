import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtworkDocument } from '../src/editor/document.ts';
import { ArtworkWorkspace, defaultEditor } from '../src/editor/workspace.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { IDENTITY } from '../src/math/affine.ts';
import type { SvgScene } from '../src/scene/types.ts';

function document(): ArtworkDocument {
  const paint = {fill:'#f80',stroke:null,fillRule:'nonzero' as const,fillOpacity:1,strokeOpacity:1,strokeWidth:1,
    lineCap:'butt' as const,lineJoin:'miter' as const,miterLimit:4,dashArray:[],dashOffset:0};
  const scene: SvgScene = {width:400,height:300,viewBox:{minX:10,minY:20,width:200,height:150},preserveAspectRatio:'none',
    title:'Source title',description:'Source description',clipPaths:[],root:{kind:'group',id:'root',sourceId:null,name:'Root',
      transform:[2,0,0,2,-20,-40],opacity:1,visible:true,locked:false,paint,clipPath:null,
      children:[{kind:'path',id:'shape',sourceId:'shape',name:'Shape',sourceKind:'path',transform:IDENTITY,
        opacity:1,visible:true,locked:false,paint,clipPath:null,
        commands:[{type:'M',x:20,y:30},{type:'L',x:80,y:30},{type:'L',x:80,y:70},{type:'Z'}]}]}};
  return new ArtworkDocument(scene);
}
const source = {filename:'art.svg',originalSource:'<svg xmlns="http://www.w3.org/2000/svg"/>'};

test('workspace shares one chronological history across boards and structure',() => {
  const workspace = new ArtworkWorkspace(),first = workspace.add(document(),'First',source);
  assert.equal(workspace.canUndo,false,'First board initializes a baseline');
  first.document.rename('shape','First edit'); workspace.observe();
  const second = workspace.add(document(),'Second',source);
  second.document.rename('shape','Second edit'); workspace.observe();
  workspace.switchTo(first.id); workspace.rename(first.id,'Renamed');
  assert.equal(workspace.undoLabel,'Rename artboard');
  workspace.undo(); assert.equal(workspace.artboards[0]!.name,'First');
  workspace.undo(); assert.equal(workspace.active!.id,second.id); assert.equal(second.document.nodes.get('shape')!.name,'Shape');
  workspace.undo(); assert.equal(workspace.artboards.length,1);
  workspace.undo(); assert.equal(first.document.nodes.get('shape')!.name,'Shape');
  assert.equal(workspace.canUndo,false);
  workspace.redo(); workspace.redo(); workspace.redo(); workspace.redo();
  assert.equal(workspace.artboards[0]!.name,'Renamed');
  assert.equal(second.document.nodes.get('shape')!.name,'Second edit');
});

test('document edits on a different board cut the global redo branch',() => {
  const workspace = new ArtworkWorkspace(),first = workspace.add(document(),'First',source),second = workspace.add(document(),'Second',source);
  second.document.rename('shape','Discarded'); workspace.observe(); workspace.undo();
  workspace.switchTo(first.id); first.document.rename('shape','Replacement'); workspace.observe();
  assert.equal(workspace.canRedo,false);
  workspace.undo(); workspace.undo();
  assert.equal(workspace.artboards.length,1); assert.equal(first.document.nodes.get('shape')!.name,'Shape');
});

test('duplicate/delete retain independent documents, reservations and per-board editor contexts',() => {
  const workspace = new ArtworkWorkspace(),first = workspace.add(document(),'Original',source);
  first.document.select(['shape']);
  const editor = {...defaultEditor(),selection:['shape'],camera:{x:12,y:34,zoom:2},timeline:{clipId:null,seconds:0,fps:30,speed:0.5,loop:false}};
  workspace.setEditor(first,editor);
  const second = workspace.duplicate(first.id);
  assert.notEqual(second.document,first.document); assert.deepEqual(workspace.editor(second),editor);
  second.document.rename('shape','Copy only'); workspace.observe();
  assert.equal(first.document.nodes.get('shape')!.name,'Shape');
  workspace.remove(first.id); assert.equal(workspace.remove(second.id),false,'The last board is retained');
  workspace.undo(); assert.equal(workspace.editor(workspace.artboards[0]!).camera.zoom,2);
  const encoded = workspace.capture(),restored = ArtworkWorkspace.fromProject(decodeProject(encodeProject(encoded)));
  assert.deepEqual(restored.capture(),encoded);
  assert.equal(restored.canUndo,false);
  restored.remove(first.id); const added = restored.add(document(),'Third',source);
  assert.notEqual(added.id,first.id); assert.notEqual(added.id,second.id);
});

test('resize changes canvas extent only, preserves viewBox origin and all authored transforms',() => {
  const workspace = new ArtworkWorkspace(),board = workspace.add(document(),'Board',source),doc = board.document;
  const before = doc.projectState(),camera = {x:23,y:45,zoom:1.75};
  workspace.setEditor(board,{...defaultEditor(),camera});
  doc.resizeArtboard(630,210); workspace.observe();
  assert.equal(doc.scene.width,630); assert.equal(doc.scene.height,210);
  assert.equal(doc.scene.viewBox.minX,10); assert.equal(doc.scene.viewBox.minY,20);
  assert.equal(doc.scene.root,before.scene.root); assert.equal(doc.rig,before.rig);
  assert.deepEqual(workspace.editor(board).camera,camera);
  workspace.undo(); assert.equal(doc.scene,before.scene);
  workspace.redo(); assert.equal(doc.scene.width,630);
});

test('structural validation rolls back invalid boards and names without touching the old workspace',() => {
  const workspace = new ArtworkWorkspace(),board = workspace.add(document(),'Valid',source);
  assert.throws(() => workspace.rename(board.id,' '));
  assert.equal(workspace.active!.name,'Valid'); assert.equal(workspace.canUndo,false);
  const bad = document(); bad.resizeArtboard(500,400);
  assert.throws(() => workspace.add(bad,'Bad',{...source,originalSource:'x'.repeat(2_000_001)}));
  assert.equal(workspace.artboards.length,1); assert.equal(workspace.active!.id,board.id);
  assert.equal(workspace.canUndo,false); assert.doesNotThrow(() => encodeProject(workspace.capture()));
});

test('all-board serialization validation rejects an otherwise valid document edit atomically',() => {
  const workspace = new ArtworkWorkspace(),first = workspace.add(document(),'First',source);
  workspace.add(document(),'Second',source);
  // An invalid workspace header must reject an edit even on an inactive artboard.
  workspace.name = ' ';
  const before = first.document.scene;
  assert.throws(() => first.document.rename('shape','Rejected'),(error: Error) => /could no longer be saved/.test(error.message) && !error.message.includes('$'),'Never the path inside the file');
  assert.equal(first.document.scene,before); assert.equal(first.document.nodes.get('shape')!.name,'Shape');
  workspace.name = 'Recovered'; assert.doesNotThrow(() => encodeProject(workspace.capture()));
});
