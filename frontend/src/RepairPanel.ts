import {adoptRepair, repairAction, repairArtifactUrl, selectWorkflowRepair, startRepair, subscribeProject, type ProjectSnapshot, type RepairRun} from "./api";
import {Viewer} from "./Viewer";

const text = (tag: string, value: string) => {const node=document.createElement(tag);node.textContent=value;return node;};

export class RepairPanel {
  private dialog=document.createElement("dialog");
  private body=document.createElement("div");
  private progress=document.createElement("p");
  private error=document.createElement("p");
  private viewport=document.createElement("div");
  private previewSection=document.createElement("section");
  private partChoices=document.createElement("aside");
  private previewStatus=document.createElement("span");
  private reviewSection=document.createElement("div");
  private reportSection=document.createElement("section");
  private previewTools=document.createElement("fieldset");
  private explodeSlider=document.createElement("input");
  private explodeValue=text("span","0%");
  private previewRequest=0;
  private previewReady=false;
  private preview: Viewer | null = null;
  private snap: ProjectSnapshot | null = null;
  private selected="";
  private signature="";
  private submitting=false;
  private unsubscribeProject: (()=>void) | null = null;

  constructor(private changed: (snap: ProjectSnapshot) => void, private workflow = false) {
    this.dialog.className=workflow?"repair-dialog workflow-repair-dialog":"repair-dialog";this.dialog.setAttribute("aria-label","保形修复与检查");
    const header=document.createElement("header");header.append(text("h2","保形修复与检查"));
    const close=this.button("关闭",()=>this.dialog.close());header.append(close);
    this.viewport.className="repair-viewport";this.error.setAttribute("role","alert");
    this.previewSection.className="repair-preview-section";
    this.previewTools.className="repair-view-tools";this.previewTools.setAttribute("aria-label","修复预览视图控制");
    const sliderLabel=document.createElement("label");sliderLabel.className="slider-wrap";
    this.explodeSlider.type="range";this.explodeSlider.min="0";this.explodeSlider.max="100";this.explodeSlider.step="1";this.explodeSlider.value="0";
    this.explodeSlider.setAttribute("aria-label","修复预览分离程度");
    this.explodeSlider.addEventListener("input",()=>this.setExplode(Number(this.explodeSlider.value)));
    sliderLabel.append("分离",this.explodeSlider,this.explodeValue);
    this.partChoices.className="repair-part-choices";
    this.partChoices.setAttribute("aria-label","候选部件选择");
    this.previewStatus.setAttribute("role","status");
    this.previewStatus.className="repair-preview-status";
    const toolbar=document.createElement("div");toolbar.className="repair-view-toolbar";
    this.previewTools.append(sliderLabel);toolbar.append(this.previewTools,this.previewStatus);
    const previewMain=document.createElement("div");previewMain.className="repair-preview-main";
    if(workflow){
      const navigation=document.createElement("div");navigation.className="workflow-repair-navigation";
      navigation.setAttribute("role","group");navigation.setAttribute("aria-label","相机和鼠标操作");
      const select=this.button("选择模式",()=>setMode("select"));
      const rotate=this.button("旋转模式",()=>setMode("orbit"));
      const setMode=(mode:"select"|"orbit")=>{
        this.preview?.setPointerMode(mode);
        select.setAttribute("aria-pressed",String(mode==="select"));
        rotate.setAttribute("aria-pressed",String(mode==="orbit"));
      };
      setMode("select");
      navigation.append(select,rotate);
      for(const [label,view] of [["立体","perspective"],["正视","front"],["顶视","top"],["适配","fit"]] as const)
        navigation.append(this.button(label,()=>this.preview?.alignCamera(view)));
      const hint=document.createElement("small");hint.textContent="左键点击或框选部件 · 右键旋转 · 中键平移 · 滚轮缩放";
      navigation.append(hint);
      toolbar.prepend(navigation);
      toolbar.append(this.button("装配视图",()=>this.setExplode(0)),this.button("重置视角",()=>this.preview?.reset()));
      previewMain.append(this.viewport,toolbar);
    }else previewMain.append(toolbar,this.viewport,this.reviewSection);
    const workspace=document.createElement("div");workspace.className="repair-preview-workspace";
    if(workflow)workspace.append(previewMain);else workspace.append(this.partChoices,previewMain);
    this.reviewSection.className="repair-review";
    this.previewSection.append(workspace);this.previewSection.hidden=true;
    this.reportSection.className="repair-report";this.reportSection.setAttribute("aria-label","修复日志");this.reportSection.hidden=true;
    if(workflow){
      const result=document.createElement("section");result.className="workflow-repair-result";
      result.append(this.progress,this.error,this.previewSection);
      const sidebar=document.createElement("aside");sidebar.className="workflow-repair-sidebar";
      sidebar.append(text("h3","修复参数与检查"),this.body,this.partChoices,this.reviewSection,this.reportSection);
      const layout=document.createElement("div");layout.className="workflow-repair-layout";
      layout.append(result,sidebar);this.dialog.append(header,layout);
    }else this.dialog.append(header,this.progress,this.error,this.body,this.previewSection,this.reportSection);
    document.body.append(this.dialog);
    this.dialog.addEventListener("close",()=>this.stopUpdates());
  }
  open(snap: ProjectSnapshot) {
    this.stopUpdates();
    if(this.snap?.id!==snap.id)this.selected="";
    this.snap=snap;this.selected=snap.active_repair ?? "";this.signature="";
    if(!this.dialog.open)this.dialog.showModal();this.update(snap);
    if(this.workflow)this.unsubscribeProject=subscribeProject(snap.id,latest=>{
      if(this.dialog.open&&this.snap?.id===latest.id)this.update(latest);
    });
  }
  private stopUpdates() {this.unsubscribeProject?.();this.unsubscribeProject=null;}
  update(snap: ProjectSnapshot) {
    this.snap=snap;if(!this.dialog.open)return;
    const active=this.selected===snap.active_repair;
    this.progress.textContent=active&&snap.status==="running"?`${snap.message} · ${snap.progress}%`:"";
    const meter=this.body.querySelector<HTMLProgressElement>("progress");
    if(meter&&active&&snap.status==="running")meter.value=snap.progress;
    const option=this.body.querySelector<HTMLSelectElement>('select[aria-label="修复记录"]')?.selectedOptions[0];
    if(option&&active&&snap.status==="running"){
      const index=(snap.repair_runs??[]).findIndex(run=>run.id===this.selected);
      if(index>=0)option.textContent=`修复 ${index+1} · 处理中 ${snap.progress}%`;
    }
    const key=JSON.stringify([snap.id,snap.active_round,snap.active_revision,snap.rounds.map(r=>r.part_merges),snap.repair_runs,this.selected,snap.status]);
    if(key===this.signature)return;this.signature=key;this.render(snap);
  }
  private button(label: string, action: ()=>void) {
    const b=document.createElement("button");b.type="button";b.textContent=label;b.className="ghost small";
    if(this.workflow)b.className="workflow-button";
    b.onclick=action;return b;
  }
  private async act(work: ()=>Promise<ProjectSnapshot>): Promise<boolean> {
    if(this.submitting)return false;this.submitting=true;this.error.textContent="";
    try {const snap=await work();this.selected=snap.active_repair??this.selected;this.changed(snap);this.signature="";this.update(snap);return true;}
    catch(error){this.error.textContent=error instanceof Error?error.message:String(error);return false;}
    finally{this.submitting=false;}
  }
  private current(snap: ProjectSnapshot, run: RepairRun) {
    const merges=snap.rounds.find(r=>r.name===snap.active_round)?.part_merges??[];
    return run.binding.round_name===snap.active_round && (
      run.binding.revision_name===snap.active_revision && JSON.stringify(run.binding.part_merges)===JSON.stringify(merges) ||
      this.workflow && Boolean(run.workflow_revision) && run.workflow_revision===snap.active_revision && !merges.length);
  }
  private switchable(snap: ProjectSnapshot, run: RepairRun) {
    const round=snap.rounds.find(r=>r.name===run.binding.round_name);
    return this.workflow&&run.binding.round_name===snap.active_round&&Boolean(round)&&
      !round!.part_merges?.length&&(!run.binding.revision_name||round!.revisions?.some(r=>r.name===run.binding.revision_name));
  }
  private async show(snap: ProjectSnapshot, run: RepairRun, parts: string[] = []): Promise<boolean> {
    const request=++this.previewRequest;
    const preserveView=this.previewReady;
    this.previewStatus.textContent="正在更新预览…";
    this.viewport.hidden=false;this.previewTools.hidden=false;this.previewTools.disabled=true;this.preview??=new Viewer(this.viewport);
    const kind=parts.length?"selection":"before";
    const query=new URLSearchParams();
    if(this.workflow)query.set("workflow","true");
    if(kind==="selection")query.set("part_names",parts.join(","));
    const url=repairArtifactUrl(snap.id,run.id,kind)+(query.size?`?${query}`:"");
    try {
      await this.preview.load(url,preserveView);
      if(request!==this.previewRequest)return false;
      this.previewReady=true;
      this.previewTools.disabled=false;this.setExplode(Number(this.explodeSlider.value));
      this.previewStatus.textContent=parts.length?`预览：${parts.length} 个候选，其余保留原模型`:"未勾选候选，显示修复前模型";
      return true;
    } catch(error) {
      if(request===this.previewRequest)this.previewStatus.textContent=`预览失败：${String(error)}`;
      return false;
    }
  }
  private setExplode(percent: number) {
    this.explodeSlider.value=String(percent);this.explodeValue.textContent=`${percent}%`;
    this.explodeSlider.setAttribute("aria-valuetext",`${percent}%`);this.preview?.setExplode(percent/100);
  }
  private render(snap: ProjectSnapshot) {
    const active=this.selected===snap.active_repair;
    this.reportSection.replaceChildren();this.reportSection.hidden=true;
    this.body.replaceChildren();this.partChoices.replaceChildren();this.reviewSection.replaceChildren();this.previewSection.hidden=true;
    this.viewport.hidden=true;this.previewTools.hidden=true;this.previewRequest++;this.previewReady=false;
    const runs=snap.repair_runs??[];
    if(runs.length){
      const chooser=document.createElement("select");chooser.setAttribute("aria-label","修复记录");
      chooser.add(new Option("确认当前部件，创建新修复",""));
      runs.forEach((r,i)=>{
        const outputActive=this.workflow&&Boolean(r.applied_revision)&&r.applied_revision===snap.active_revision;
        const state=active&&r.id===snap.active_repair&&snap.status==="running"?`处理中 ${snap.progress}%`:
          outputActive?"已输出":r.status==="checked"?"检查通过":r.status==="running"?"处理中":r.status==="needs_attention"?(this.workflow?"候选已生成":"需要处理"):"已中断";
        chooser.add(new Option(`修复 ${i+1} · ${state}`,r.id));
      });
      chooser.value=this.selected;chooser.onchange=()=>{this.selected=chooser.value;this.signature="";this.update(this.snap!);};this.body.append(chooser);
    }
    const run=runs.find(r=>r.id===this.selected);
    if(!run){
      this.body.append(text("p","确认分件 → 生成缺失区域补全参考 → 按参考重建缺口曲面 → 检查原表面与装配干涉。原始 P2 模型用于约束整体造型。"));
      this.body.append(text("p","补全图用于决定封口、圆顶和内侧曲面的形状参数。保留原部件的位置与已有表面，不重新调用 Tripo 生成零件。"));
      this.body.append(text("p","识别到头部与头发时，会先拟合圆润后脑，再生成匹配的头发内腔；关闭 AI 参考也会执行这项本地修形。"));
      const label=document.createElement("label"),check=document.createElement("input");check.type="checkbox";check.checked=false;
      label.append(check,document.createTextNode(" AI 参考驱动修形（使用当前连接的 Tripo 图片与视觉接口，产生费用；取消则运行本地修形）"));
      this.body.append(label,text("p","修复候选使用部件纯色，不转移原纹理。未验证打印壁厚、尺寸和配合公差。"));
      const start=this.button("确认部件，开始保形修复",()=>void this.act(()=>startRepair(snap,check.checked)));
      start.className=this.workflow?"workflow-button workflow-primary":"primary";start.disabled=snap.status==="running";this.body.append(start);return;
    }
    const current=this.current(snap,run),applied=Boolean(run.applied_revision)&&run.applied_revision===snap.active_revision;
    if(active&&run.status==="running"&&snap.status==="running"){
      const progress=document.createElement("progress");progress.max=100;progress.value=snap.progress;
      progress.setAttribute("aria-label","保形修复进度");
      this.body.append(progress);
    }
    this.body.append(text("p",`已确认 ${run.part_count} 个部件。${applied?(this.workflow?"所选候选已送往下游节点。":"此结果已应用。"):current?"绑定当前部件版本。":this.switchable(snap,run)?"可选择此记录的候选并切换节点输出。":"这是历史版本，可查看，不能应用到当前部件。"}`));
    this.previewSection.hidden=false;
    if(!run.report){
      this.partChoices.append(text("h3","候选部件"),text("p","候选完成后可勾选预览。"));
      for(const label of Object.values(run.part_labels))this.partChoices.append(text("p",label));
      if(!this.workflow){const restore=this.button("撤回此次人工采纳",()=>{});restore.disabled=true;this.reviewSection.append(restore);}
      void this.show(snap,run);
      this.body.append(text("p",run.error??(snap.status==="running"?"正在修复，可关闭窗口，稍后从下一步入口查看。":"任务中断，可从已保存的部件继续。")));
      if(snap.status!=="running"){
        const resume=this.button("继续修复",()=>void this.act(()=>repairAction(snap.id,run.id,"resume")));resume.disabled=!current;this.body.append(resume);
      }
      return;
    }
    const report=run.report;
    this.reportSection.hidden=false;this.reportSection.append(text("h3","修复日志"));
    this.reportSection.append(text("p",this.workflow
      ? "勾选已生成的候选后会直接更新节点输出；具体检查结果见修复日志。"
      : report.status==="checked"?"几何与装配采样检查通过，请查看外形后应用。":"自动检查未通过。可在预览左侧选择候选部件，再人工采纳；缺件、开口或自交不能采纳。"));
    this.reportSection.append(text("p",`干涉 ${report.collisions.length} 组 · ${report.unchecked_parts.length} 个失败部件未参与检查 · 抽离路径${report.path_status==="sampled_pass"?"离散采样通过":"未通过或未完成"}`));
    const name=(n:string)=>run.part_labels[n]??n;
    const list=document.createElement("ul");
    for(const row of report.parts){
      const method=row.strategy?({boundary_patch:"按参考重建缺口曲面",convex_accessory:"按原尺寸重建硬表面",preserve:"保留原形",rounded_head:"圆润后脑重建",matched_hair_cavity:"与圆润头部匹配的头发内腔"}[row.strategy]??row.strategy):"";
      const detail=[method,row.plan?.reason,row.added_faces!=null?`净增 ${row.added_faces} 面`:"",
        row.surface_max_ratio!=null?`原表面最大采样偏移 ${(row.surface_max_ratio*100).toFixed(2)}%`:"",
        row.removed_faces?`清理/重建 ${row.removed_faces} 面`:"",
        row.cavity?`按头部修出内腔，移除体积 ${(row.cavity.removed_volume_ratio*100).toFixed(2)}%`:"",
        row.issues.length?row.issues.join("；"):`水密${row.after?.watertight?"通过":"未通过"}；原表面偏移 P95 ${((row.surface_p95_ratio??0)*100).toFixed(2)}%`].filter(Boolean).join("；");
      list.append(text("li",`${name(row.name)}：${detail}`));
    }this.reportSection.append(list);
    if(report.collisions.length)this.reportSection.append(text("p",report.collisions.map(c=>`${name(c.a)} ↔ ${name(c.b)}`).join("；")));
    if(report.reference){const link=document.createElement("a");link.href=repairArtifactUrl(snap.id,run.id,"reference");link.target="_blank";link.rel="noopener";link.textContent="查看 AI 补全参考图";this.reportSection.append(link);}
    if(report.reference_driven){const link=document.createElement("a");link.href=repairArtifactUrl(snap.id,run.id,"plan");link.target="_blank";link.rel="noopener";link.textContent=" · 查看实际使用的修形参数";this.reportSection.append(link);}
    if(report.reference_driven && current){const retry=this.button("复用参考，重新修形（不调用 API）",()=>void this.act(()=>startRepair(snap,true,run.id)));retry.disabled=snap.status==="running";this.reportSection.append(retry);}
    if(report.reference_error)this.reportSection.append(text("p",`参考图生成失败：${report.reference_error}`));
    this.reportSection.append(text("p",report.limits));
    this.renderReview(snap,run,current,applied);
  }

  private renderReview(snap: ProjectSnapshot, run: RepairRun, current: boolean, applied: boolean) {
    const report=run.report!;
    if(applied && run.manual_review){
      this.reportSection.append(text("p",`${this.workflow?"已选候选":"已人工采纳"}：${run.manual_review.part_names.map(n=>run.part_labels[n]??n).join("、")}。其余部件保留修复前模型。${this.workflow?"":"当前组合未通过装配与打印检查。"}`));
    }
    const canChoose=report.candidate&&["checked","needs_attention"].includes(run.status);
    const canAdopt=current&&!applied&&canChoose;
    const selected=new Set<string>(applied?(run.manual_review?.part_names??report.parts.map(r=>r.name)):[]),inputs=new Map<string,HTMLInputElement>();
    let previewLoaded=false,selectionVersion=0;
    const choices=document.createElement("fieldset");choices.disabled=snap.status==="running";
    choices.append(text("legend","候选部件"));
    this.partChoices.append(choices,text("p",this.workflow?"勾选即更新节点输出；未勾选的部件保留原模型。":"各部件可独立勾选，勾选即预览。未勾选时保留原模型。"));
    const adopt=this.workflow?null:this.button(applied?"已应用候选":"应用候选",()=>void this.act(()=>
      report.status==="checked"&&report.parts.every(row=>selected.has(row.name))
        ?repairAction(snap.id,run.id,"apply")
        :adoptRepair(snap.id,run.id,[...selected])));
    if(adopt)adopt.className="primary";
    const selectable=()=>[...inputs].filter(([,input])=>!input.disabled);
    let toggleAll: HTMLButtonElement;
    const update=()=>{
      const available=selectable();
      toggleAll.disabled=!available.length||snap.status==="running";
      toggleAll.textContent=available.length&&available.every(([name])=>selected.has(name))?"取消全选":"全选";
      if(adopt)adopt.disabled=!canAdopt||!previewLoaded||!selected.size||snap.status==="running";
    };
    const refreshPreview=()=>{
      const version=++selectionVersion;
      previewLoaded=false;update();
      void this.show(snap,run,[...selected]).then(loaded=>{
        if(version!==selectionVersion)return;
        previewLoaded=loaded;update();
      });
    };
    let committed=new Set(selected);
    const commitSelection=async()=>{
      choices.disabled=true;
      const ok=await this.act(()=>selectWorkflowRepair(snap.id,run.id,[...selected]));
      if(ok)return;
      selected.clear();for(const name of committed)selected.add(name);
      for(const [name,input] of inputs)input.checked=selected.has(name);
      choices.disabled=snap.status==="running";
      refreshPreview();
    };
    toggleAll=this.button("全选",()=>{
      const available=selectable(),checkAll=!available.every(([name])=>selected.has(name));
      for(const [name,input] of available){input.checked=checkAll;if(checkAll)selected.add(name);else selected.delete(name);}
      refreshPreview();
      if(this.workflow)void commitSelection();
    });
    choices.append(toggleAll);
    for(const row of report.parts){
      const label=document.createElement("label"),check=document.createElement("input");check.type="checkbox";
      const invalid=!canChoose||this.workflow&&!current&&!this.switchable(snap,run)||row.status==="failed"||!this.workflow&&(!row.after?.watertight||Object.values(row.self_intersections??{}).some(v=>v>0));
      check.disabled=invalid;check.checked=selected.has(row.name)&&!invalid;if(invalid)selected.delete(row.name);inputs.set(row.name,check);
      label.append(check,`${run.part_labels[row.name]??row.name}${row.status==="failed"?"（未生成修复候选）":""}`);
      check.onchange=()=>{
        if(check.checked)selected.add(row.name);else selected.delete(row.name);
        refreshPreview();
        if(this.workflow)void commitSelection();
      };
      choices.append(label);
    }
    committed=new Set(selected);
    if(adopt){
      this.reviewSection.append(adopt);
      const restore=this.button("撤回此次人工采纳",()=>void this.act(()=>repairAction(snap.id,run.id,"restore")));
      const activeRound=snap.rounds.find(r=>r.name===snap.active_round);
      restore.disabled=!applied||!run.manual_review||snap.status==="running"||
        snap.active_round!==run.binding.round_name||Boolean(activeRound?.part_merges?.length);
      this.reviewSection.append(restore);
    }
    refreshPreview();
  }
}
