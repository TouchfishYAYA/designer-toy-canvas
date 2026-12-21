"""Local mesh renders for qualitative repair reference sheets."""
import numpy as np
import trimesh
from PIL import Image, ImageDraw


def render(mesh, direction, size=280):
    forward = np.asarray(direction, dtype=float)
    forward /= np.linalg.norm(forward)
    right = np.cross([0., 1., 0.], forward)
    if np.linalg.norm(right) < 1e-6:
        right = np.cross([1., 0., 0.], forward)
    right /= np.linalg.norm(right)
    up = np.cross(forward, right)
    camera = np.column_stack([right, up, forward])
    center = mesh.bounds.mean(axis=0)
    projected = (mesh.vertices-center) @ camera
    scale = size*.8/max(float(np.max(np.ptp(projected[:, :2], axis=0))), 1e-9)
    screen = projected[:, :2]*[scale, -scale] + size/2
    depth = np.full((size, size), -np.inf)
    pixels = np.full((size, size, 3), 245, dtype=np.uint8)
    light = np.array([-.35, .6, .75]); light /= np.linalg.norm(light)
    brightness = .35 + .65*np.abs(mesh.face_normals @ camera @ light)
    for index, face in enumerate(mesh.faces):
        p, z = screen[face], projected[face, 2]
        lo = np.maximum(np.floor(p.min(axis=0)).astype(int), 0)
        hi = np.minimum(np.ceil(p.max(axis=0)).astype(int), size-1)
        if np.any(lo > hi): continue
        x,y = np.meshgrid(np.arange(lo[0], hi[0]+1)+.5, np.arange(lo[1], hi[1]+1)+.5)
        a,b,c = p
        denominator = (b[1]-c[1])*(a[0]-c[0])+(c[0]-b[0])*(a[1]-c[1])
        if abs(denominator)<1e-10: continue
        w0=((b[1]-c[1])*(x-c[0])+(c[0]-b[0])*(y-c[1]))/denominator
        w1=((c[1]-a[1])*(x-c[0])+(a[0]-c[0])*(y-c[1]))/denominator
        w2=1-w0-w1
        znew=w0*z[0]+w1*z[1]+w2*z[2]
        region=depth[lo[1]:hi[1]+1,lo[0]:hi[0]+1]
        mask=(w0>=0)&(w1>=0)&(w2>=0)&(znew>region)
        region[mask]=znew[mask]
        pixels[lo[1]:hi[1]+1,lo[0]:hi[0]+1][mask]=np.array([80,160,180])*brightness[index]
    return Image.fromarray(pixels)


def reference_sheet(parts, reports):
    uncertain={r['name'] for r in reports if r['issues']}
    chosen=[p for p in parts if p.name in uncertain][:6]
    sheet=Image.new('RGB',(840,310*(len(chosen)+1)),'white')
    draw=ImageDraw.Draw(sheet)
    rows=[('overall',trimesh.util.concatenate([p.mesh for p in parts]))]+[(p.name,p.mesh) for p in chosen]
    for row,(name,mesh) in enumerate(rows):
        counts=np.bincount(mesh.edges_unique_inverse)
        boundary=mesh.edges_unique[counts==1]
        direction=np.array([1.,.25,0.])
        if len(boundary):
            vertices=mesh.vertices[np.unique(boundary)]
            _,_,axes=np.linalg.svd(vertices-vertices.mean(0),full_matrices=False)
            direction=axes[-1]+[0,.01,0]
            if np.linalg.norm(np.cross([0,1,0],direction))<.01:direction=direction+[.1,0,0]
        for column,view in enumerate((direction,-direction,np.array([0.,.25,1.]))):
            sheet.paste(render(mesh,view),(column*280,row*310+25))
        draw.text((8,row*310+5),name,fill='black')
    return sheet


def completion_sheet(parts, descriptors, baseline):
    """All parts, three fixed views each; no six-part truncation or hidden cameras."""
    rows = [('P2 BASELINE', baseline, None)] + [
        (f"{p.name}: {d['label']}", p.mesh, d) for p, d in zip(parts, descriptors)]
    width, height = 768, 310
    sheet = Image.new('RGB', (width*2, height*((len(rows)+1)//2)), 'white')
    draw = ImageDraw.Draw(sheet)
    cameras = []
    for index, (name, mesh, descriptor) in enumerate(rows):
        x, y = (index % 2)*width, (index//2)*height
        direction = np.array([0., .15, 1.])
        if descriptor and descriptor['openings']:
            direction = np.array(descriptor['openings'][0]['outward'])
        # Third camera is orthogonal to the main opening view, not a duplicate.
        side = np.cross(direction, [0., 1., 0.])
        if np.linalg.norm(side) < .01: side = np.cross(direction, [1., 0., 0.])
        views = [direction, -direction, side]
        for column, view in enumerate(views):
            sheet.paste(render(mesh, view, 256), (x+column*256, y+28))
        draw.text((x+8, y+6), name.encode('ascii', 'replace').decode(), fill='black')
        draw.text((x+8, y+288), 'opening view                 opposite                    side', fill='black')
        cameras.append({'panel': index, 'name': name, 'directions': [v.tolist() for v in views],
                        'center': mesh.bounds.mean(axis=0).tolist(), 'projection': 'orthographic'})
    return sheet, cameras
