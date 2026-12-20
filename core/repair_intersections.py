"""Geometric diagnostics including shared-vertex pairs and coplanar overlap."""
import numpy as np
from scipy.spatial import cKDTree

def candidate_pairs(mesh):
    triangles=mesh.triangles; lower=triangles.min(axis=1);upper=triangles.max(axis=1)
    centers=triangles.mean(axis=1);radii=np.linalg.norm(triangles-centers[:,None],axis=2).max(axis=1)
    tree=cKDTree(centers); pairs=[]; maximum=radii.max()
    for i,center in enumerate(centers):
        near=np.array(tree.query_ball_point(center,radii[i]+maximum),dtype=int);near=near[near>i]
        if not len(near):continue
        near=near[np.all(lower[near]<=upper[i]+1e-12,axis=1)&np.all(upper[near]>=lower[i]-1e-12,axis=1)]
        pairs.extend((i,int(j)) for j in near)
    return np.asarray(pairs,dtype=int).reshape(-1,2)

def clip_area(a,b):
    def cross(u,v):return u[0]*v[1]-u[1]*v[0]
    if cross(b[1]-b[0],b[2]-b[0])<0:b=b[::-1]
    polygon=list(a)
    for i in range(3):
        start=b[i];end=b[(i+1)%3];edge=end-start
        old=polygon;polygon=[]
        if not old:break
        for j,current in enumerate(old):
            previous=old[j-1];dc=cross(edge,current-start);dp=cross(edge,previous-start)
            if (dc>=0)!=(dp>=0):polygon.append(previous+(current-previous)*dp/(dp-dc))
            if dc>=0:polygon.append(current)
    if len(polygon)<3:return 0.
    p=np.asarray(polygon)
    return abs(np.sum(p[:,0]*np.roll(p[:,1],-1)-p[:,1]*np.roll(p[:,0],-1)))/2

def intersections(mesh):
    pairs=candidate_pairs(mesh)
    if not len(pairs):return {'proper_pairs':[],'coplanar_pairs':[]}
    triangles=mesh.triangles;a=triangles[pairs[:,0]];b=triangles[pairs[:,1]]
    hit=np.zeros(len(pairs),bool)
    epsilon=float(max(mesh.extents))*1e-6
    for source,target in [(a,b),(b,a)]:
        e1=target[:,1]-target[:,0];e2=target[:,2]-target[:,0]
        area2=np.linalg.norm(np.cross(e1,e2),axis=1)
        u_min=epsilon*np.linalg.norm(e2,axis=1)/np.maximum(area2,1e-30)
        v_min=epsilon*np.linalg.norm(e1,axis=1)/np.maximum(area2,1e-30)
        w_min=epsilon*np.linalg.norm(target[:,2]-target[:,1],axis=1)/np.maximum(area2,1e-30)
        for k in range(3):
            origin=source[:,k];direction=source[:,(k+1)%3]-origin
            p=np.cross(direction,e2);det=np.einsum('ij,ij->i',e1,p)
            valid=np.abs(det)>1e-15; inv=np.divide(1.,det,out=np.zeros_like(det),where=valid)
            tvec=origin-target[:,0];u=np.einsum('ij,ij->i',tvec,p)*inv;q=np.cross(tvec,e1)
            v=np.einsum('ij,ij->i',direction,q)*inv;t=np.einsum('ij,ij->i',e2,q)*inv
            t_min=epsilon/np.maximum(np.linalg.norm(direction,axis=1),1e-30)
            hit|=valid&(u>u_min)&(v>v_min)&(u+v<1-w_min)&(t>t_min)&(t<1-t_min)
    normals=mesh.face_normals[pairs[:,0]]
    aligned=np.abs(np.einsum('ij,ij->i',normals,mesh.face_normals[pairs[:,1]]))>1-1e-9
    near_plane=np.max(np.abs(np.einsum('ijk,ik->ij',b-a[:,:1],normals)),axis=1)<max(mesh.extents)*1e-9
    coplanar=[]
    for i in np.where(aligned&near_plane)[0]:
        axis=int(np.argmax(np.abs(normals[i])));aa=np.delete(a[i],axis,axis=1);bb=np.delete(b[i],axis,axis=1)
        if clip_area(aa,bb)>max(mesh.extents)**2*1e-12:coplanar.append(pairs[i].tolist())
    return {'proper_pairs':pairs[hit].tolist(),'coplanar_pairs':coplanar}
